import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { setDeadlineCompletion } from '@/lib/deadlines/completion'
import { buildPayrollCycle, loadPayrollCycle, type CycleFacts, type CycleRun } from '../payroll-cycle'

const SMALL = { vat_registered: true, vat_taxable_base_over_40m: false }

function facts(overrides: Partial<CycleFacts> = {}): CycleFacts {
  return {
    today: '2026-12-10',
    payDay: 25,
    runs: [],
    waiting: { absence_requests: 0, worked_hours_reports: 0, pay_input_reports: 0, employees_with_login: 0 },
    taxSettings: SMALL,
    ...overrides,
  }
}

function run(overrides: Partial<CycleRun> = {}): CycleRun {
  return {
    id: '7e2a0000-0000-4000-8000-000000000001',
    status: 'draft',
    period_year: 2026,
    period_month: 12,
    payment_date: '2026-12-23',
    calculation_params: null,
    roster_rows: 1,
    uncalculated_rows: 0,
    payslips: { sent: 0, failed: 0 },
    salaries_not_paid_out: 0,
    agi_filed: false,
    ...overrides,
  }
}

const stateOf = (cycle: ReturnType<typeof buildPayrollCycle>) => Object.fromEntries(cycle.steps.map((s) => [s.key, s.state]))

describe('buildPayrollCycle', () => {
  it('Ägarskuld off: no owner interest step, seven steps', () => {
    const cycle = buildPayrollCycle(facts({ runs: [run({ status: 'paid' })] }))
    expect(cycle.steps.map((s) => s.key)).toEqual(['inputs', 'calculate', 'approve', 'payslips', 'pay', 'agi', 'book'])
    expect(cycle.owner_interest).toBeUndefined()
  })

  it('Ägarskuld on with the month\'s interest to book: a step before the AGI, due the AGI month\'s last day', () => {
    const pending = { from: '2026-11-25', through: '2026-12-10', gross: 300, tax: 90, net: 210 }
    const cycle = buildPayrollCycle(facts({ runs: [run({ status: 'paid', payslips: { sent: 1, failed: 0 } })], ownerInterest: { pending } }))
    expect(cycle.steps.map((s) => s.key)).toEqual(['inputs', 'calculate', 'approve', 'payslips', 'pay', 'owner_interest', 'agi', 'book'])
    expect(cycle.steps.find((s) => s.key === 'owner_interest')).toMatchObject({ state: 'current', actor: 'you', due_date: '2026-12-31' })
    expect(cycle.next_step).toBe('owner_interest')
    expect(cycle.owner_interest).toEqual({ pending })
  })

  it('Ägarskuld on with the month\'s interest booked: the step is done and the AGI is next', () => {
    const cycle = buildPayrollCycle(facts({ runs: [run({ status: 'paid', payslips: { sent: 1, failed: 0 } })], ownerInterest: { pending: null } }))
    expect(stateOf(cycle)).toMatchObject({ owner_interest: 'done', agi: 'current' })
    expect(cycle.next_step).toBe('agi')
  })

  it('without a run: the next month on the company payday, the run to start', () => {
    const cycle = buildPayrollCycle(facts())
    expect(cycle.period).toEqual({ period_year: 2026, period_month: 12 })
    expect(cycle.payment_date).toBe('2026-12-25')
    expect(cycle.run).toBeNull()
    expect(cycle.next_step).toBe('calculate')
    expect(stateOf(cycle)).toMatchObject({ inputs: 'done', calculate: 'current', approve: 'upcoming', book: 'upcoming' })
  })

  it('reports waiting on the employer hold the inputs step, whoever else reports', () => {
    const cycle = buildPayrollCycle(facts({
      runs: [run()],
      waiting: { absence_requests: 2, worked_hours_reports: 1, pay_input_reports: 0, employees_with_login: 4 },
    }))
    const inputs = cycle.steps.find((s) => s.key === 'inputs')!
    expect(inputs).toMatchObject({ state: 'attention', actor: 'you' })
    expect(cycle.next_step).toBe('inputs')
  })

  it('a tillägg waiting on the employer holds the inputs step too', () => {
    const cycle = buildPayrollCycle(facts({
      runs: [run()],
      waiting: { absence_requests: 0, worked_hours_reports: 0, pay_input_reports: 1, employees_with_login: 4 },
    }))
    expect(cycle.steps.find((s) => s.key === 'inputs')).toMatchObject({ state: 'attention', actor: 'you' })
    expect(cycle.next_step).toBe('inputs')
  })

  it('with nothing waiting and employees reporting themselves, the inputs are theirs', () => {
    const cycle = buildPayrollCycle(facts({ runs: [run()], waiting: { absence_requests: 0, worked_hours_reports: 0, pay_input_reports: 0, employees_with_login: 3 } }))
    expect(cycle.steps.find((s) => s.key === 'inputs')).toMatchObject({ state: 'done', actor: 'employees' })
  })

  it('dates the approval the banking day before payday, and the AGI by its due day', () => {
    // Payday Wednesday 23 December 2026: approve by Tuesday the 22nd. The
    // December AGI is due on 17 January (the 17th in January and August),
    // a Sunday in 2027, so on Monday the 18th.
    const cycle = buildPayrollCycle(facts({ runs: [run({ status: 'review', calculation_params: {} })] }))
    expect(cycle.steps.find((s) => s.key === 'approve')).toMatchObject({ due_date: '2026-12-22', state: 'current' })
    expect(cycle.steps.find((s) => s.key === 'pay')!.due_date).toBe('2026-12-23')
    expect(cycle.steps.find((s) => s.key === 'agi')!.due_date).toBe('2027-01-18')
    expect(stateOf(cycle)).toMatchObject({ inputs: 'done', calculate: 'done' })
  })

  it('a calculation an input changed since is not done', () => {
    const cycle = buildPayrollCycle(facts({ runs: [run({ status: 'draft', calculation_params: {}, uncalculated_rows: 1 })] }))
    expect(cycle.run?.calculation).toBe('stale')
    expect(cycle.next_step).toBe('calculate')
  })

  it.each(['draft', 'review'])('a %s with amounts and nobody left on it is calculated again before it is approved', (status) => {
    const emptied = run({ status, calculation_params: {}, roster_rows: 0, total_gross: 30000 })
    const cycle = buildPayrollCycle(facts({ runs: [emptied] }))
    expect(cycle.run?.calculation).toBe('stale')
    expect(cycle.next_step).toBe('calculate')

    // Calculated with nobody on it, it is a nollkörning.
    const nollkorning = buildPayrollCycle(facts({ runs: [{ ...emptied, total_gross: 0 }] }))
    expect(nollkorning.run?.calculation).toBe('current')
    expect(nollkorning.next_step).toBe('approve')
  })

  it('an approval past its day is attention', () => {
    const cycle = buildPayrollCycle(facts({ today: '2026-12-23', runs: [run({ status: 'review', calculation_params: {} })] }))
    expect(stateOf(cycle).approve).toBe('attention')
  })

  it('approved: the payslips come before the pay, which never waits for them', () => {
    const approved = run({ status: 'approved', calculation_params: {} })
    const cycle = buildPayrollCycle(facts({ runs: [approved] }))
    expect(cycle.steps.map((s) => s.key)).toEqual(['inputs', 'calculate', 'approve', 'payslips', 'pay', 'agi', 'book'])
    expect(cycle.next_step).toBe('payslips')
    expect(stateOf(cycle)).toMatchObject({ approve: 'done', payslips: 'current', pay: 'upcoming' })

    const sent = buildPayrollCycle(facts({ runs: [{ ...approved, payslips: { sent: 4, failed: 0 } }] }))
    expect(sent.next_step).toBe('pay')
    expect(stateOf(sent)).toMatchObject({ payslips: 'done', pay: 'current' })

    // Paid before the payslips went out: the pay is done, the payslips are next.
    const paidFirst = buildPayrollCycle(facts({ today: '2026-12-23', runs: [{ ...approved, status: 'paid' }] }))
    expect(stateOf(paidFirst)).toMatchObject({ pay: 'done', payslips: 'current' })
    expect(paidFirst.next_step).toBe('payslips')
  })

  it('after payment: payslips, AGI and booking remain, in that order', () => {
    const cycle = buildPayrollCycle(facts({ today: '2026-12-28', runs: [run({ status: 'paid', calculation_params: {}, payslips: { sent: 4, failed: 0 } })] }))
    expect(stateOf(cycle)).toMatchObject({ approve: 'done', pay: 'done', payslips: 'done', agi: 'current', book: 'upcoming' })
    expect(cycle.next_step).toBe('agi')
  })

  describe('while the payment of a salary is stopped', () => {
    const stopped = { calculation_params: {}, payslips: { sent: 4, failed: 0 }, salaries_not_paid_out: 1 }

    it.each(['paid', 'booked'])('a %s run is still to pay, and the AGI, which has its day, comes first', (status) => {
      const cycle = buildPayrollCycle(facts({ today: '2026-12-28', runs: [run({ ...stopped, status })] }))
      expect(stateOf(cycle)).toMatchObject({ pay: 'attention', agi: 'current' })
      expect(cycle.next_step).toBe('agi')
      expect(cycle.run?.salaries_not_paid_out).toBe(1)
    })

    it('once the AGI is filed the pay is next, and a run marked paid is booked after it', () => {
      const cycle = buildPayrollCycle(facts({ today: '2026-12-28', runs: [run({ ...stopped, status: 'paid', agi_filed: true })] }))
      expect(stateOf(cycle)).toMatchObject({ pay: 'attention', book: 'upcoming' })
      expect(cycle.next_step).toBe('pay')
    })

    it('an approved run with only the pay left before it is booked: the pay is next, and attention before its day too', () => {
      const cycle = buildPayrollCycle(facts({ today: '2026-12-21', runs: [run({ ...stopped, status: 'approved', agi_filed: true })] }))
      expect(stateOf(cycle)).toMatchObject({ pay: 'attention', book: 'upcoming' })
      expect(cycle.next_step).toBe('pay')
    })

    it('a month booked with its AGI filed leaves the checklist all the same', () => {
      const cycle = buildPayrollCycle(facts({ today: '2027-01-14', runs: [run({ ...stopped, status: 'booked', agi_filed: true })] }))
      expect(cycle.period).toEqual({ period_year: 2027, period_month: 1 })
    })
  })

  it('a payslip that failed to reach someone keeps the step open', () => {
    const cycle = buildPayrollCycle(facts({ today: '2026-12-28', runs: [run({ status: 'booked', calculation_params: {}, payslips: { sent: 3, failed: 1 } })] }))
    expect(stateOf(cycle).payslips).toBe('attention')
  })

  it('a month booked with its AGI filed is finished: the cycle moves to the next month', () => {
    const cycle = buildPayrollCycle(facts({
      today: '2027-01-14',
      runs: [run({ status: 'booked', calculation_params: {}, payslips: { sent: 4, failed: 0 }, agi_filed: true })],
    }))
    expect(cycle.period).toEqual({ period_year: 2027, period_month: 1 })
    expect(cycle.payment_date).toBe('2027-01-25')
    expect(cycle.run).toBeNull()
  })

  it('a month without a run says when it is created by itself, and that Accounted does it', () => {
    const cycle = buildPayrollCycle(facts({ autoRunDaysBefore: 5 }))
    expect(cycle.auto_run_date).toBe('2026-12-20')
    expect(cycle.steps.find((s) => s.key === 'calculate')).toMatchObject({ actor: 'accounted' })
    expect(buildPayrollCycle(facts({ runs: [run()], autoRunDaysBefore: 5 })).auto_run_date).toBeNull()
  })

  it('takes the oldest month not finished first', () => {
    const cycle = buildPayrollCycle(facts({
      today: '2027-01-08',
      runs: [
        run({ id: '7e2a0000-0000-4000-8000-000000000002', period_year: 2027, period_month: 1, payment_date: '2027-01-25' }),
        run({ status: 'booked', calculation_params: {}, payslips: { sent: 4, failed: 0 }, agi_filed: false }),
      ],
    }))
    expect(cycle.period).toEqual({ period_year: 2026, period_month: 12 })
    expect(cycle.next_step).toBe('agi')
  })
})

describe('loadPayrollCycle: who is on the run and what of it is calculated', () => {
  const COMPANY = '5c1f0000-0000-4000-8000-000000000001'
  const DRAFT = {
    id: 'r-dec', status: 'draft', period_year: 2026, period_month: 12, payment_date: '2026-12-23', calculation_params: {}, is_correction: false, paid_at: null,
    total_gross: 30000, total_tax: 7000, total_net: 23000, total_avgifter: 9426, total_vacation_accrual: 3600,
  }

  /** The draft as the select asks for it, with this many employees, the last `uncalculated` of them without a calculation. */
  async function calculationOf(employees: number, uncalculated: number, draft: Record<string, unknown> = DRAFT) {
    const mock = createTableMockSupabase({
      company_settings: { data: { salary_pay_day: 25 } },
      salary_runs: (calls) => {
        if (calls.some((c) => c.method === 'not')) return { data: [] } // agiPeriodFiled: no kvittens
        const asked = String(calls.find((c) => c.method === 'select')!.args[0]).split(',').map((column) => column.trim())
        return { data: [Object.fromEntries(asked.map((column) => [column, draft[column]]))] }
      },
      salary_run_employees: (calls) => ({ count: calls.some((c) => c.method === 'is' && c.args[0] === 'calculation_breakdown') ? uncalculated : employees }),
      agi_kvittenser: { data: [] },
      agi_declarations: { data: null },
      deadlines: { data: [] },
    })
    const cycle = await loadPayrollCycle(mock.supabase as unknown as SupabaseClient, COMPANY, new Date('2026-12-10T10:00:00Z'))
    return [cycle.run?.calculation, cycle.next_step]
  }

  it('is current while everyone on it is calculated, and stale once one is not', async () => {
    expect(await calculationOf(2, 0)).toEqual(['current', 'approve'])
    expect(await calculationOf(2, 1)).toEqual(['stale', 'calculate'])
  })

  it.each(['total_gross', 'total_tax', 'total_net', 'total_avgifter', 'total_vacation_accrual'])('is stale with nobody left on it and only %s standing', async (total) => {
    const zero = { ...DRAFT, total_gross: 0, total_tax: 0, total_net: 0, total_avgifter: 0, total_vacation_accrual: 0 }
    expect(await calculationOf(0, 0, zero)).toEqual(['current', 'approve'])
    expect(await calculationOf(0, 0, { ...zero, [total]: 100 })).toEqual(['stale', 'calculate'])
  })
})

describe('loadPayrollCycle: an AGI filed outside Accounted', () => {
  const COMPANY = '5c1f0000-0000-4000-8000-000000000001'
  const booked = { status: 'booked', calculation_params: {}, is_correction: false }
  // Two runs in the November AGI, the second paid out ahead of its payment
  // date, then the run paid out in December.
  const RUNS = [
    { id: 'r-sep', period_year: 2026, period_month: 9, payment_date: '2026-11-11', paid_at: '2026-11-09T09:00:00+00:00', ...booked },
    { id: 'r-oct', period_year: 2026, period_month: 10, payment_date: '2026-11-25', paid_at: '2026-11-09T09:10:00+00:00', ...booked },
    { id: 'r-nov', period_year: 2026, period_month: 11, payment_date: '2026-12-23', paid_at: '2026-12-22T09:00:00+00:00', ...booked },
  ]
  const NOW = new Date('2026-12-23T10:00:00Z')

  type DeadlineRow = {
    tax_period: string
    is_completed: boolean
    completed_at?: string | null
    status_changed_at?: string | null
    dismissed_at?: string | null
  }
  // agi-filings.mark: the filing date at noon, and the moment of the mark.
  const MARKED: DeadlineRow = {
    tax_period: '2026-11',
    is_completed: true,
    completed_at: '2026-11-10T12:00:00+00:00',
    status_changed_at: '2026-11-10T08:00:00+00:00',
  }

  /** The company's rows, the deadlines answered for the period asked for as the table would. */
  function company(deadlines: DeadlineRow[], runs: unknown[] = RUNS) {
    return createTableMockSupabase({
      company_settings: { data: { salary_pay_day: 25, vat_registered: true, vat_taxable_base_over_40m: false } },
      salary_runs: (calls) => {
        // agiPeriodFiled asks for runs with a kvittens stamp: none has one.
        const stamped = calls.some((c) => c.method === 'not' && c.args[0] === 'agi_submitted_at')
        return { data: stamped ? [] : runs }
      },
      agi_kvittenser: { data: [] },
      agi_declarations: { data: null },
      deadlines: (calls) => {
        const period = calls.find((c) => c.method === 'eq' && c.args[0] === 'tax_period')?.args[1]
        const live = calls.some((c) => c.method === 'is' && c.args[0] === 'dismissed_at' && c.args[1] === null)
        return {
          data: deadlines
            .filter((d) => d.tax_period === period && d.is_completed && !(live && d.dismissed_at))
            .map((d) => ({ completed_at: d.completed_at ?? null, status_changed_at: d.status_changed_at ?? null })),
        }
      },
    })
  }
  afterEach(() => {
    vi.useRealTimers()
  })
  const load = (mock: ReturnType<typeof company>) => {
    const client = mock.supabase as unknown as SupabaseClient
    return loadPayrollCycle(client, COMPANY, NOW)
  }

  it('a period whose AGI deadline is marked done is filed: the cycle moves to the run after it', async () => {
    const mock = company([
      MARKED,
      { tax_period: '2026-12', is_completed: false },
    ])
    const cycle = await load(mock)
    expect(cycle.run?.salary_run_id).toBe('r-nov')
    const agi = cycle.steps.find((s) => s.key === 'agi')!
    expect(agi.due_date).toBe('2027-01-18')
    expect(agi.state).not.toBe('done')
    expect(mock.findCalls('deadlines', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(mock.findCalls('deadlines', 'eq')).toContainEqual(['tax_deadline_type', 'arbetsgivardeklaration'])
    expect(mock.findCalls('deadlines', 'eq')).toContainEqual(['is_completed', true])
  })

  it('a period whose deadline is still open keeps the month, its AGI late', async () => {
    const cycle = await load(company([{ tax_period: '2026-11', is_completed: false }]))
    expect(cycle.run?.salary_run_id).toBe('r-sep')
    expect(cycle.steps.find((s) => s.key === 'agi')).toMatchObject({ state: 'attention', due_date: '2026-12-14' })
  })

  it('the mark covers the first declaration only: a correction of the month is still to be filed', async () => {
    const correction = { id: 'r-fix', period_year: 2026, period_month: 10, payment_date: '2026-11-25', paid_at: '2026-11-09T09:20:00+00:00', ...booked, is_correction: true }
    const cycle = await load(company([MARKED], [correction]))
    expect(cycle.run?.salary_run_id).toBe('r-fix')
    expect(cycle.steps.find((s) => s.key === 'agi')!.state).toBe('attention')
  })

  it('pay paid out after the mark was not in that declaration: its AGI is still asked for', async () => {
    const late = { id: 'r-late', period_year: 2026, period_month: 11, payment_date: '2026-11-27', paid_at: '2026-11-27T09:00:00+00:00', ...booked }
    const cycle = await load(company([MARKED], [RUNS[0], RUNS[1], late, RUNS[2]]))
    expect(cycle.run?.salary_run_id).toBe('r-late')
    expect(cycle.steps.find((s) => s.key === 'agi')!.state).toBe('attention')
  })

  it('a mark made later with an earlier filing date covers the pay that was out when it was made', async () => {
    const marked = { ...MARKED, completed_at: '2026-11-08T12:00:00+00:00' }
    const cycle = await load(company([marked]))
    expect(cycle.run?.salary_run_id).toBe('r-nov')
  })

  it('"Markera som inlämnad", dated the day Skatteverket booked it, covers pay recorded before the press', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T09:00:00Z'))
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    const row = { id: '5c1f0000-0000-4000-8000-0000000000d1', is_completed: false }
    enqueueMany([{ data: row }, { data: { ...row, is_completed: true } }])
    const ctx = { supabase: supabase as never, companyId: COMPANY }
    await setDeadlineCompletion(ctx, { deadlineId: row.id, isCompleted: true, doneOn: '2026-12-14' }, { dryRun: false, tickRule: null })
    const written = findCall('deadlines', 'update')![0] as Omit<DeadlineRow, 'tax_period'>

    const paidLate = RUNS.slice(0, 2).map((run) => ({ ...run, paid_at: '2026-12-18T09:00:00+00:00' }))
    const cycle = await load(company([{ tax_period: '2026-11', ...written }], [...paidLate, RUNS[2]]))
    expect(cycle.run?.salary_run_id).toBe('r-nov')
  })

  it('a run not paid out yet is not covered by the mark', async () => {
    const unpaid = { ...RUNS[0], id: 'r-unpaid', status: 'approved', paid_at: null }
    const cycle = await load(company([MARKED], [unpaid]))
    expect(cycle.run?.salary_run_id).toBe('r-unpaid')
    expect(cycle.steps.find((s) => s.key === 'agi')!.state).not.toBe('done')
  })

  it('a dismissed deadline is no mark', async () => {
    const cycle = await load(company([{ ...MARKED, dismissed_at: '2026-11-12T08:00:00+00:00' }]))
    expect(cycle.run?.salary_run_id).toBe('r-sep')
  })

  it('an unreadable deadline is an error, never "not filed"', async () => {
    const mock = company([])
    mock.setTable('deadlines', { data: null, error: { message: 'boom' } })
    await expect(load(mock)).rejects.toMatchObject({ message: 'boom' })
  })
})
