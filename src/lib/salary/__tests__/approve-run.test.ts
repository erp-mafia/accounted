/**
 * The approval rules every door applies (validateRunForApproval) and the
 * review → approved step the dashboard route and the v1 verb share
 * (approveReviewedSalaryRun), lib/salary/approve-run.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/events', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('@/lib/salary/ytd', () => ({
  refreshRunYtd: vi.fn().mockResolvedValue({ ok: true, updated: 0 }),
}))
vi.mock('@/lib/salary/payslips/vacation-balance-snapshot', () => ({
  snapshotRunVacationBalances: vi.fn().mockResolvedValue({ ok: true, updated: 0 }),
}))

import {
  approveReviewedSalaryRun,
  negativeNetPayees,
  validateRunForApproval,
  type ApprovalRosterRow,
} from '../approve-run'
import { eventBus } from '@/lib/events'
import { rdDeductionSnapshot } from '@/lib/salary/rd-deduction'
import { refreshRunYtd } from '@/lib/salary/ytd'
import { snapshotRunVacationBalances } from '@/lib/salary/payslips/vacation-balance-snapshot'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never
const ARGS = { companyId: 'company-1', userId: 'user-1', salaryRunId: 'run-1', log }
/** A roster row's id and updated_at, as the approval reads them and the move holds to them. */
const CHECKED = { id: 'sre-1', updated_at: '2026-06-20T10:00:00.000000+00:00' }

function row(overrides: Partial<ApprovalRosterRow> = {}, employee: Partial<NonNullable<ApprovalRosterRow['employee']>> = {}): ApprovalRosterRow {
  return {
    employee_id: 'e1',
    calculation_breakdown: { steps: [] },
    net_salary: 23000,
    tax_withheld: 7000,
    tax_withheld_override: null,
    avgifter_basis: 30000,
    avgifter_rate: 0.3142,
    avgifter_category: 'standard',
    employee: {
      first_name: 'Anna',
      last_name: 'Svensson',
      clearing_number: '8327',
      bank_account_number: '123456789',
      email: 'anna@example.se',
      f_skatt_status: 'a_skatt',
      ...employee,
    },
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('validateRunForApproval', () => {
  it('passes a calculated roster with payable bank details and email', () => {
    expect(validateRunForApproval([row()])).toEqual({
      uncalculated: [],
      blocking: [],
      bankDetails: [],
      warnings: [],
    })
  })

  it('blocks a roster row without a calculation, by name', () => {
    const verdict = validateRunForApproval([row({ calculation_breakdown: null })])
    expect(verdict.uncalculated).toEqual(['Anna Svensson'])
    expect(verdict.blocking).toEqual(['Anna Svensson: Beräkning saknas, kör beräkning först'])
  })

  it('blocks an avgift adjusted on a payslip calculated without underlag for it, and only there', () => {
    const sports = { avgifter_category: 'sports_compensation', avgifter_amount_override: 500 }
    const [problem] = validateRunForApproval([row(sports)]).blocking
    expect(problem).toContain('Anna Svensson: Lönebeskedet är beräknat som idrottsersättning')
    expect(problem).toContain('Rensa justeringen')
    const [certificate] = validateRunForApproval([row({ ...sports, avgifter_category: 'foreign_social_insurance' })]).blocking
    expect(certificate).toContain('Anna Svensson: Lönebeskedet är beräknat för en anställd som tillhör ett annat lands socialförsäkring')
    expect(validateRunForApproval([row({ ...sports, avgifter_amount_override: 0 })]).blocking).toEqual([])
    expect(validateRunForApproval([row({ ...sports, avgifter_amount_override: null })]).blocking).toEqual([])
    expect(validateRunForApproval([row({ ...sports, avgifter_category: 'standard' })]).blocking).toEqual([])
  })

  it('reminds of a month nobody answered for FoU-avdraget, and only then', () => {
    // As a calculation leaves it: whoever the month was confirmed for is in the snapshot.
    const run = { status: 'review', calculation_params: rdDeductionSnapshot('2026-12-23', ['e1']), payment_date: '2026-12-23' }
    const warnings = (over: Partial<ApprovalRosterRow>, rd_deduction = true) =>
      validateRunForApproval([row(over, { rd_deduction })], run).warnings
    const reminder = ['Anna Svensson: Ingen har svarat om FoU-avdrag för 2026-12, så inget avdrag görs']
    expect(warnings({ rd_month: null })).toEqual(reminder)
    // Answered for November, and the run was moved since.
    expect(warnings({ rd_month: 'hours_met', rd_month_period: '2026-11' })).toEqual(reminder)
    expect(warnings({ rd_month: 'hours_met', rd_month_period: '2026-12' })).toEqual([])
    expect(warnings({ rd_month: 'not_met', rd_month_period: '2026-12' })).toEqual([])
    expect(warnings({ rd_month: null }, false)).toEqual([])
  })

  it('says so when a confirmed month gives no FoU-avdrag, and why', () => {
    const params = { avgifterTotal: 0.3142, avgifterAlderspension: 0.1021, ...rdDeductionSnapshot('2026-12-23', ['e1']) }
    const warnings = (over: Partial<ApprovalRosterRow>, calculation_params: unknown = params) =>
      validateRunForApproval([row({ rd_month: 'hours_met', rd_month_period: '2026-12', ...over }, { rd_deduction: true })], {
        status: 'review',
        calculation_params,
        payment_date: '2026-12-23',
      }).warnings
    // Made: nothing to say.
    expect(warnings({})).toEqual([])
    // The avgift was adjusted by hand after the calculation made the avdrag.
    expect(warnings({ avgifter_amount_override: 5000 })).toEqual([
      'Anna Svensson: Inget FoU-avdrag görs fast svaret är ja, för arbetsgivaravgiften är justerad för hand. Ta bort justeringen om avdraget ska göras',
    ])
    // 67 or older at the start of the year.
    expect(warnings({ avgifter_category: 'reduced_65plus', avgifter_rate: 0.1021 })).toEqual([
      'Anna Svensson: Inget FoU-avdrag görs fast svaret är ja, för personen hade fyllt 67 vid årets ingång eller har ingen lön med arbetsgivaravgifter',
    ])
    // Both: taking the adjustment away would not give the avdrag, so it is not asked for.
    expect(warnings({ avgifter_category: 'reduced_65plus', avgifter_rate: 0.1021, avgifter_amount_override: 2000 })).toEqual([
      'Anna Svensson: Inget FoU-avdrag görs fast svaret är ja, för personen hade fyllt 67 vid årets ingång eller har ingen lön med arbetsgivaravgifter',
    ])
    // Calculated with a yes after the run was read: the run read says nothing about it.
    expect(warnings({}, { avgifterTotal: 0.3142, avgifterAlderspension: 0.1021 })).toEqual([])
    // Answered no, and a run whose calculation is not there to judge by.
    expect(warnings({ rd_month: 'not_met', avgifter_amount_override: 5000 })).toEqual([])
    expect(warnings({}, null)).toEqual([])
    expect(warnings({ calculation_breakdown: null, avgifter_amount_override: 5000 })).toEqual([])
  })

  it('names a row whose employee is gone by its employee id, and still blocks it', () => {
    const verdict = validateRunForApproval([row({ calculation_breakdown: null, employee: null })])
    expect(verdict.uncalculated).toEqual(['e1'])
  })

  it('asks for bank details only for an employee with a payout', () => {
    const verdict = validateRunForApproval([
      row({}, { clearing_number: null, bank_account_number: null }),
      row(
        { employee_id: 'e2', net_salary: 0, tax_withheld: 0 },
        { first_name: 'Nils', last_name: 'Noll', clearing_number: null, bank_account_number: null },
      ),
    ])
    expect(verdict.bankDetails).toHaveLength(1)
    expect(verdict.bankDetails[0]).toMatch(/^Anna Svensson:/)
    expect(verdict.blocking).toEqual([])
  })

  it('counts a tax override into the payout that needs an account', () => {
    // Net 0 as calculated, but 500 kr less tax withheld by override: 500 kr
    // goes to the bank, so an account is needed.
    const verdict = validateRunForApproval([
      row({ net_salary: 0, tax_withheld: 500, tax_withheld_override: 0 }, { clearing_number: null, bank_account_number: null }),
    ])
    expect(verdict.bankDetails).toHaveLength(1)
  })

  it('warns about F-skatt not verified and a missing email', () => {
    const verdict = validateRunForApproval([row({}, { f_skatt_status: 'not_verified', email: null })])
    expect(verdict.warnings).toEqual([
      'Anna Svensson: F-skatten är inte kontrollerad: 30 % skatteavdrag och fulla avgifter tillämpas',
      'Anna Svensson: E-post saknas, lönebesked kan inte skickas',
    ])
    expect(verdict.blocking).toEqual([])
  })

  it('blocks a draft that was never calculated, even with an empty roster (the review step\'s rule)', () => {
    const verdict = validateRunForApproval([], { status: 'draft', calculation_params: null })
    expect(verdict.blocking).toEqual(['Lönekörningen är inte beräknad: beräkna den först.'])
  })

  it('leaves a run past draft to the row rule', () => {
    expect(validateRunForApproval([], { status: 'review', calculation_params: null }).blocking).toEqual([])
  })

  // A nettolöneavdrag larger than the cash pay left a negative net that the
  // booking refused only after the approval, as an unbalanced verifikat.
  it('blocks a negative net pay, naming the employee and the amount', () => {
    const verdict = validateRunForApproval([
      row({ net_salary: -1200, tax_withheld: 0 }),
      row({ employee_id: 'e2' }, { first_name: 'Nils', last_name: 'Nilsson' }),
    ])
    expect(verdict.blocking).toHaveLength(1)
    expect(verdict.blocking[0]).toMatch(/^Anna Svensson: Nettolönen blir negativ \(.1.200,00 kr\)/)
    expect(verdict.blocking[0]).toContain('minska nettolöneavdragen eller skatten')
    // No payout, so no bank details are asked for it.
    expect(verdict.bankDetails).toEqual([])
  })

  it('counts a tax override into the net it judges', () => {
    // Net 0 as calculated, 300 kr more tax withheld by override: -300 kr.
    const negative = negativeNetPayees([row({ net_salary: 0, tax_withheld: 0, tax_withheld_override: 300 })])
    expect(negative).toEqual([{ employee_id: 'e1', name: 'Anna Svensson', net_salary: -300 }])
  })

  it('passes a net pay of exactly 0 and judges no uncalculated row', () => {
    expect(negativeNetPayees([row({ net_salary: 0, tax_withheld: 0 })])).toEqual([])
    expect(negativeNetPayees([row({ calculation_breakdown: null, net_salary: -50 })])).toEqual([])
  })
})

describe('approveReviewedSalaryRun', () => {
  it('answers SALARY_RUN_NOT_FOUND for a run outside the company', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })

    const result = await approveReviewedSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
  })

  it('answers SALARY_RUN_APPROVE_NOT_REVIEW with the current status', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'run-1', status: 'draft' } })

    const result = await approveReviewedSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({
      ok: false,
      code: 'SALARY_RUN_APPROVE_NOT_REVIEW',
      details: { current_status: 'draft' },
    })
  })

  it('refuses a blocking problem even when forced, and writes nothing', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: { id: 'run-1', status: 'review' } }, { data: [row({ calculation_breakdown: null })] }])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS, { force: true })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('SALARY_APPROVE_BLOCKED')
      expect(result.verdict?.blocking).toEqual(['Anna Svensson: Beräkning saknas, kör beräkning först'])
    }
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('refuses a negative net pay even when forced, and writes nothing', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: { id: 'run-1', status: 'review' } }, { data: [row({ net_salary: -500, tax_withheld: 0 })] }])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS, { force: true })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('SALARY_APPROVE_BLOCKED')
      expect(result.verdict?.blocking[0]).toMatch(/^Anna Svensson: Nettolönen blir negativ/)
    }
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('reminds of a month nobody answered for FoU-avdraget, reading what the question needs', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', status: 'review', payment_date: '2026-12-23' } },
      { data: [{ ...row({ rd_month: null }, { rd_deduction: true }), ...CHECKED }] },
      { data: { id: 'run-1', status: 'approved' } },
    ])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS)

    // A reminder, never a stop: the avdrag can be corrected later.
    expect(result.ok && result.data.warnings).toEqual(['Anna Svensson: Ingen har svarat om FoU-avdrag för 2026-12, så inget avdrag görs'])
    expect(findCall('salary_runs', 'select')?.[0]).toContain('payment_date')
    const columns = findCall('salary_run_employees', 'select')?.[0]
    for (const column of ['rd_month', 'rd_month_period', 'rd_deduction']) expect(columns).toMatch(new RegExp(`\\b${column}\\b`))
  })

  it('refuses missing bank details unless forced', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', status: 'review' } },
      { data: [row({}, { clearing_number: null, bank_account_number: null })] },
    ])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('SALARY_APPROVE_BANK_DETAILS_MISSING')
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('approves when forced past bank details, keeping them on the warnings', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', status: 'review' } },
      { data: [{ ...row({}, { clearing_number: null, bank_account_number: null, email: null }), ...CHECKED }] },
      { data: { id: 'run-1', status: 'approved' } },
    ])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS, { force: true })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.data.run).toEqual({ id: 'run-1', status: 'approved' })
      expect(result.data.warnings[0]).toMatch(/^Anna Svensson:/)
      expect(result.data.warnings).toContain('Anna Svensson: E-post saknas, lönebesked kan inte skickas')
    }
    // The move holds to the roster as checked (approve_salary_run), never a bare update.
    expect(supabase.rpc).toHaveBeenCalledWith('approve_salary_run', {
      p_company_id: 'company-1',
      p_salary_run_id: 'run-1',
      p_from_status: 'review',
      p_roster: [CHECKED],
      p_approved_by: 'user-1',
    })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(refreshRunYtd).toHaveBeenCalledWith(supabase, { companyId: 'company-1', salaryRunId: 'run-1' })
    // The payslip's semestersaldo is frozen with the approval.
    expect(snapshotRunVacationBalances).toHaveBeenCalledWith(supabase, { companyId: 'company-1', salaryRunId: 'run-1' })
    expect(eventBus.emit).toHaveBeenCalledWith({
      type: 'salary_run.approved',
      payload: { salaryRunId: 'run-1', approvedBy: 'user-1', userId: 'user-1', companyId: 'company-1' },
    })
  })

  it('validates without writing on a dry run', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: { id: 'run-1', status: 'review' } }, { data: [row()] }])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS, { dryRun: true })

    expect(result).toEqual({
      ok: true,
      data: { run: null, warnings: [], verdict: { uncalculated: [], blocking: [], bankDetails: [], warnings: [] } },
    })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
    expect(snapshotRunVacationBalances).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('answers NOT_REVIEW when a concurrent approval won, and emits nothing', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', status: 'review' } },
      { data: [{ ...row(), ...CHECKED }] },
      { data: null }, // approve_salary_run moved nothing
      { data: { status: 'approved' } }, // the other approval's
    ])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS)

    expect(result).toEqual({ ok: false, code: 'SALARY_RUN_APPROVE_NOT_REVIEW', details: { reason: 'race' } })
    expect(supabase.rpc).toHaveBeenCalledWith('approve_salary_run', expect.objectContaining({ p_from_status: 'review' }))
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  // A clear of the calculation that lands between the check and the move
  // leaves the roster other than checked: approve_salary_run moves nothing,
  // and the refusal names who has to be calculated again.
  it('refuses a roster that changed since the check, naming who lost the calculation, and approves nothing', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', status: 'review' } },
      { data: [{ ...row(), ...CHECKED }] },
      { data: null }, // approve_salary_run moved nothing
      { data: { status: 'review' } }, // still where the check found it
      { data: [{ ...row({ calculation_breakdown: null }), ...CHECKED, updated_at: '2026-06-20T10:05:00.000000+00:00' }] },
    ])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS)

    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_APPROVE_BLOCKED',
      verdict: {
        uncalculated: ['Anna Svensson'],
        blocking: [
          'Lönekörningen ändrades medan den godkändes: granska den och godkänn igen.',
          'Anna Svensson: Beräkning saknas, kör beräkning först',
        ],
      },
    })
    expect(refreshRunYtd).not.toHaveBeenCalled()
    expect(snapshotRunVacationBalances).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  // A clear of several rows of the run can wait on the approval's row locks
  // while the approval waits on the clear's: Postgres cancels one of the two.
  it('answers a deadlock with a clear like the race it is: nothing moved, and who lost the calculation', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', status: 'review' } },
      { data: [{ ...row(), ...CHECKED }] },
      { error: { code: '40P01', message: 'deadlock detected' } },
      { data: { status: 'review' } },
      { data: [{ ...row({ calculation_breakdown: null }), ...CHECKED }] },
    ])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS)

    expect(result).toMatchObject({ ok: false, code: 'SALARY_APPROVE_BLOCKED', verdict: { uncalculated: ['Anna Svensson'] } })
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('answers SALARY_RUN_NOT_FOUND for a run deleted since the check', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', status: 'review' } },
      { data: [{ ...row(), ...CHECKED }] },
      { data: null }, // approve_salary_run moved nothing
      { data: null }, // and the run is gone
    ])

    expect(await approveReviewedSalaryRun(supabase as never, ARGS)).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('approves a calculated draft only when the door asks for it, locked on draft', async () => {
    const calculatedDraft = { id: 'run-1', status: 'draft', calculation_params: { tax_year: 2026 } }
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([
      { data: calculatedDraft },
      { data: [{ ...row(), ...CHECKED }] },
      { data: { id: 'run-1', status: 'approved' } },
    ])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS, { fromDraft: true })

    expect(result).toMatchObject({ ok: true, data: { run: { status: 'approved' } } })
    expect(supabase.rpc).toHaveBeenCalledWith('approve_salary_run', expect.objectContaining({ p_from_status: 'draft' }))
    expect(eventBus.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'salary_run.approved' }))
  })

  it('refuses a draft never calculated even when the door takes drafts', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: { id: 'run-1', status: 'draft', calculation_params: null } }, { data: [] }])

    const result = await approveReviewedSalaryRun(supabase as never, ARGS, { fromDraft: true })

    expect(result).toMatchObject({
      ok: false,
      code: 'SALARY_APPROVE_BLOCKED',
      verdict: { blocking: ['Lönekörningen är inte beräknad: beräkna den först.'] },
    })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })
})

describe('an utlägg on a payslip that is paid already', () => {
  const CLAIM = { id: 'claim-1', status: 'registered', description: 'Kabel', expense_date: '2026-06-01', amount_sek: 450 }
  /** The run in review, Anna's payslip with the utlägg on it, and what the register says of the claim. */
  function reviewed(claim: Record<string, unknown>, paidByOwnVerifikat: boolean, status = 'review') {
    return createTableMockSupabase({
      salary_runs: { data: { id: 'run-1', status, calculation_params: { avgifterTotal: 0.3142 } } },
      salary_run_employees: {
        data: [{ ...row(), ...CHECKED, line_items: [{ source_expense_claim_id: null, amount: 30000 }, { source_expense_claim_id: 'claim-1', amount: 450 }] }],
      },
      expense_claims: { data: [{ ...CLAIM, ...claim }] },
      'rpc:expense_claims_paid_by_own_verifikat': {
        data: paidByOwnVerifikat ? [{ expense_claim_id: 'claim-1', journal_entry_id: 'je-1' }] : [],
      },
      'rpc:approve_salary_run': { data: { id: 'run-1', status: 'approved' } },
    })
  }

  // The claim stays registered: its verifikat was corrected to credit 1930 in place of the debt.
  it.each([
    ['its own verifikat now says the company paid the purchase', {}, true],
    ['it has been marked paid', { status: 'paid' }, false],
  ] as const)('stops the approval and says which one when %s, forced or not', async (_when, claim, own) => {
    for (const force of [false, true]) {
      const { supabase } = reviewed(claim, own)

      const result = await approveReviewedSalaryRun(supabase as never, ARGS, { force })

      expect(result).toMatchObject({ ok: false, code: 'SALARY_APPROVE_BLOCKED' })
      const blocking = result.ok ? [] : (result.verdict?.blocking ?? [])
      expect(blocking).toHaveLength(1)
      expect(blocking[0]).toMatch(/^Anna Svensson: Utlägget Kabel \(2026-06-01\)/)
      expect(blocking[0]).toContain('450,00')
      // Its line goes only from a draft: the run is in review.
      expect(blocking[0]).toContain('tas först tillbaka till utkast')
      expect(supabase.rpc).not.toHaveBeenCalledWith('approve_salary_run', expect.anything())
    }
  })

  it('approves a run whose utlägg is still owed', async () => {
    const { supabase } = reviewed({}, false)

    const result = await approveReviewedSalaryRun(supabase as never, ARGS)

    expect(result).toMatchObject({ ok: true, data: { run: { status: 'approved' } } })
  })

  it('approves nothing when the claims cannot be read', async () => {
    const { supabase, setTable } = reviewed({}, false)
    setTable('rpc:expense_claims_paid_by_own_verifikat', { error: { message: 'timeout' } })

    const result = await approveReviewedSalaryRun(supabase as never, ARGS)

    expect(result).toMatchObject({ ok: false, code: 'SALARY_RUN_APPROVE_FAILED', readFailed: true })
    expect(supabase.rpc).not.toHaveBeenCalledWith('approve_salary_run', expect.anything())
  })

  it('reads the claims of a large run in lists the gateway takes', async () => {
    const ids = Array.from({ length: 250 }, (_, n) => `claim-${n}`)
    const { supabase, setTable, findCalls } = reviewed({}, false)
    setTable('salary_run_employees', {
      data: [{ ...row(), ...CHECKED, line_items: ids.map((id) => ({ source_expense_claim_id: id, amount: 10 })) }],
    })
    setTable('expense_claims', (chain) => ({
      data: (chain.find(({ method }) => method === 'in')!.args[1] as string[]).map((id) => ({ ...CLAIM, id, status: id === 'claim-249' ? 'paid' : 'registered' })),
    }))

    const result = await approveReviewedSalaryRun(supabase as never, ARGS)

    const asked = findCalls('expense_claims', 'in').map(([, list]) => list as string[])
    expect(asked.flat()).toEqual(ids)
    expect(Math.max(...asked.map((list) => list.length))).toBeLessThanOrEqual(100)
    expect(result.ok ? [] : result.verdict?.blocking).toHaveLength(1)
  })
})
