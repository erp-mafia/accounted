import { describe, expect, it } from 'vitest'
import { buildPayrollCycle, type CycleFacts, type CycleRun } from '../payroll-cycle'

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
    uncalculated_rows: 0,
    payslips: { sent: 0, failed: 0 },
    agi_filed: false,
    ...overrides,
  }
}

const stateOf = (cycle: ReturnType<typeof buildPayrollCycle>) => Object.fromEntries(cycle.steps.map((s) => [s.key, s.state]))

describe('buildPayrollCycle', () => {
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
