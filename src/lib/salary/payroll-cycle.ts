/**
 * The month's payroll as one checklist: what is done, what is next, who acts
 * and by when (payroll plan, phase 1). Read by the cycle card at the top of
 * Löner and by the operation salary.cycle.get (v1 and MCP), so a person and
 * an agent see the same steps.
 *
 *   inputs     what the month's pay is built from: absence, vacation, hours
 *              and tillägg employees report through their own login wait
 *              for the employer's decision here
 *   calculate  the run is calculated on its current inputs
 *   approve    the run is approved; by the banking day before payday, so the
 *              pay can reach the employees on the day
 *   payslips   the payslips are sent, before the pay: an employee who sees a
 *              missed sick day or travel compensation on the payslip can say
 *              so while the run can still be unapproved and calculated again
 *   pay        the net pay is paid out (paid_at), and no salary on it waits
 *              for a payment that stopped (countSalariesNotPaidOut)
 *   owner_interest  only with Ägarskuld turned on: the month's kontoförd
 *              ränta on the owner's loan is booked, so its skatteavdrag is in
 *              the AGI (lib/owner-debt/agi-step.ts; the AGI refuses before)
 *   agi        the arbetsgivardeklaration for the payout month is filed, with
 *              a kvittens (agiPeriodFiled) or marked as filed outside
 *              Accounted after the pay went out (agiPeriodMarkedFiled), the
 *              tax and avgifter paid by its day
 *   book       the run is booked
 *
 * The cycle is the oldest live run of the last months whose payroll is not
 * finished (booked with its AGI filed), else the next month with no run yet.
 * Nothing here writes; buildPayrollCycle is pure and loadPayrollCycle reads.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { agiReportingPeriod } from '@/lib/deadlines/agi-reporting-period'
import { agiPeriodFiled, agiPeriodMarkedFiled } from '@/lib/deadlines/agi-period-filed'
import { previousBankDayIso } from '@/lib/payments/bank-days'
import { getAgiPaymentDueDate } from '@/lib/tax/deadline-config'
import { runCalculationState, type RunAmounts, type RunCalculationState } from './calculation-state'
import { defaultRunPaymentDate, nextRunPeriod, type RunPeriod } from './next-run-period'
import { countSalariesNotPaidOut } from './payment/not-paid-out'
import { isPayslipSentStatus } from './payslips/delivery-status'
import { ownerInterestForAgiPeriod } from '@/lib/owner-debt/agi-step'

export const CYCLE_STEP_KEYS = ['inputs', 'calculate', 'approve', 'payslips', 'pay', 'owner_interest', 'agi', 'book'] as const
export type CycleStepKey = (typeof CYCLE_STEP_KEYS)[number]

/** done; current: the step to take now; attention: waits on someone and holds the month up; upcoming: later. */
export type CycleStepState = 'done' | 'current' | 'attention' | 'upcoming'

/** Who takes the step: the employer, the employees (through their own login), or Accounted by itself. */
export type CycleActor = 'you' | 'employees' | 'accounted'

export interface CycleStep {
  key: CycleStepKey
  state: CycleStepState
  actor: CycleActor
  /** The last day the step should be done, when there is one. */
  due_date: string | null
}

export interface PayrollCycle {
  period: RunPeriod
  /** The run's payment date, or the company's payday for a month with no run yet. */
  payment_date: string
  run: {
    salary_run_id: string
    status: string
    calculation: RunCalculationState
    /** Salaries whose bank payment was stopped (countSalariesNotPaidOut): above 0, why the pay is not done. */
    salaries_not_paid_out: number
  } | null
  steps: CycleStep[]
  /** The first step not done, on a run marked paid the AGI before a pay that was stopped; null when the month is finished. */
  next_step: CycleStepKey | null
  /** What waits on the employer from the employees, and how many employees report themselves. */
  waiting: {
    absence_requests: number
    worked_hours_reports: number
    pay_input_reports: number
    employees_with_login: number
  }
  /** The day the month's run is created by itself (lib/salary/auto-run.ts), while it has none; else null. */
  auto_run_date: string | null
  /** With Ägarskuld on: the kontoförd ränta to book before the AGI (pending), or null when it is booked. Absent when off. */
  owner_interest?: { pending: OwnerInterestPending | null }
}

/** The month's kontoförd ränta still to book: the period it covers and its amounts. */
export interface OwnerInterestPending {
  from: string
  through: string
  gross: number
  tax: number
  net: number
}

/** A salary run as the cycle reads it. */
export interface CycleRun extends RunAmounts {
  id: string
  status: string
  period_year: number
  period_month: number
  payment_date: string
  calculation_params: unknown
  /** The employees on the run. None on a draft or review run with amounts makes it stale. */
  roster_rows: number
  /** Those of them without a calculation: >0 on a draft or review run makes it stale. */
  uncalculated_rows: number
  payslips: { sent: number; failed: number }
  /** Salaries whose bank payment stopped (countSalariesNotPaidOut): >0 leaves a run marked paid to pay, for booking marks it by itself. */
  salaries_not_paid_out: number
  agi_filed: boolean
}

export interface CycleFacts {
  today: string
  payDay: number | null
  /** Live runs (not corrected) of the last months, any order. */
  runs: readonly CycleRun[]
  waiting: PayrollCycle['waiting']
  taxSettings: { vat_registered: boolean; vat_taxable_base_over_40m: boolean }
  /** company_settings.salary_auto_run_days_before: null when off. */
  autoRunDaysBefore?: number | null
  /** Ägarskuld turned on: the kontoförd ränta of the AGI month still to book, or null. Absent when off (no step). */
  ownerInterest?: { pending: OwnerInterestPending | null }
}

const STATUS_RANK: Record<string, number> = { draft: 0, review: 1, approved: 2, paid: 3, booked: 4 }

/** The steps as a run marked paid takes them: a pay that was stopped can wait long for a person, and the AGI has its day. */
const AGI_BEFORE_PAY: readonly CycleStepKey[] = ['inputs', 'calculate', 'approve', 'payslips', 'owner_interest', 'agi', 'pay', 'book']

function rank(status: string): number {
  return STATUS_RANK[status] ?? -1
}

/** Booked with its AGI filed: nothing of the month is left. */
function finished(run: CycleRun): boolean {
  return run.status === 'booked' && run.agi_filed
}

/**
 * The cycle as a person and an agent read it, from facts the loader read.
 * The first step not done is current; a step that waits on someone else, or
 * whose day has passed, is attention, and so is the pay, whatever its day,
 * while the bank payment of a salary is stopped.
 */
export function buildPayrollCycle(facts: CycleFacts): PayrollCycle {
  const live = [...facts.runs].sort((a, b) => a.period_year * 12 + a.period_month - (b.period_year * 12 + b.period_month))
  const open = live.find((run) => !finished(run)) ?? null
  const period: RunPeriod = open
    ? { period_year: open.period_year, period_month: open.period_month }
    : nextRunPeriod(live, new Date(`${facts.today}T12:00:00Z`))
  const paymentDate = open?.payment_date ?? defaultRunPaymentDate(period, facts.payDay)
  const agiPeriod = agiReportingPeriod({ payment_date: paymentDate, period_year: period.period_year, period_month: period.period_month })
  const agiDue = getAgiPaymentDueDate(agiPeriod.periodYear, agiPeriod.periodMonth, facts.taxSettings)
  const approveBy = previousBankDayIso(paymentDate)
  // The roster as runCalculationState reads it: one row stands for every one
  // the loader counted, with no calculation when any of them lacks it.
  const roster = open && open.roster_rows > 0 ? [{ calculation_breakdown: open.uncalculated_rows > 0 ? null : {} }] : []
  const calculation: RunCalculationState = open ? runCalculationState(open, roster) : 'not_calculated'

  const reports =
    facts.waiting.absence_requests + facts.waiting.worked_hours_reports + facts.waiting.pay_input_reports
  const status = open?.status ?? null
  const markedPaid = status !== null && rank(status) >= rank('paid')
  const notPaidOut = open?.salaries_not_paid_out ?? 0
  const done: Record<CycleStepKey, boolean> = {
    // Decided reports are in the calendar; the inputs are settled once the run
    // is approved, whatever arrives later (a late report goes to a later run).
    inputs: reports === 0 || (status !== null && rank(status) >= rank('approved')),
    calculate: status !== null && (rank(status) >= rank('approved') || calculation === 'current'),
    approve: status !== null && rank(status) >= rank('approved'),
    pay: markedPaid && notPaidOut === 0,
    owner_interest: !facts.ownerInterest?.pending,
    payslips: open !== null && open.payslips.sent > 0 && open.payslips.failed === 0,
    agi: open?.agi_filed === true,
    book: status === 'booked',
  }
  const due: Record<CycleStepKey, string | null> = {
    inputs: approveBy,
    calculate: approveBy,
    approve: approveBy,
    pay: paymentDate,
    payslips: paymentDate,
    // Credited in the AGI month, so the month's declaration carries it.
    owner_interest: lastDayOfAgiMonth(agiPeriod.periodYear, agiPeriod.periodMonth),
    agi: agiDue,
    book: null,
  }
  const actor: Record<CycleStepKey, CycleActor> = {
    // Reports that wait are the employer's to decide; with none waiting the
    // month's absence and hours come from the employees who report themselves.
    inputs: reports > 0 ? 'you' : facts.waiting.employees_with_login > 0 ? 'employees' : 'you',
    // A person presses Räkna on the run page; Accounted computes. A month
    // whose run is created by itself starts with Accounted.
    calculate: !open && facts.autoRunDaysBefore ? 'accounted' : 'you',
    approve: 'you',
    pay: 'you',
    payslips: 'you',
    owner_interest: 'you',
    agi: 'you',
    book: 'you',
  }

  // The order a run moves in: payslips, pay and AGI follow approval, booking
  // follows payment; each may be done before the step listed above it (the
  // pay never waits for the payslips).
  const shown = (key: CycleStepKey) => key !== 'owner_interest' || facts.ownerInterest !== undefined
  const nextStep = (markedPaid ? AGI_BEFORE_PAY : CYCLE_STEP_KEYS).filter(shown).find((key) => !done[key]) ?? null
  const steps: CycleStep[] = CYCLE_STEP_KEYS.filter(shown).map((key) => {
    let state: CycleStepState
    if (done[key]) state = 'done'
    else if ((key === 'inputs' && reports > 0) || (key === 'pay' && notPaidOut > 0)) state = 'attention'
    else if (due[key] !== null && due[key]! < facts.today) state = 'attention'
    else if (key === nextStep) state = 'current'
    else state = 'upcoming'
    return { key, state, actor: actor[key], due_date: due[key] }
  })

  return {
    period,
    payment_date: paymentDate,
    run: open ? { salary_run_id: open.id, status: open.status, calculation, salaries_not_paid_out: notPaidOut } : null,
    steps,
    next_step: nextStep,
    waiting: facts.waiting,
    auto_run_date: !open && facts.autoRunDaysBefore ? addDaysIso(paymentDate, -facts.autoRunDaysBefore) : null,
    ...(facts.ownerInterest ? { owner_interest: { pending: facts.ownerInterest.pending } } : {}),
  }
}

function lastDayOfAgiMonth(year: number, month: number): string {
  const d = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/** How far back a run that is not finished still makes the month: older ones are left to the runs list. */
export const CYCLE_LOOKBACK_DAYS = 75

type RunRow = RunAmounts & {
  id: string
  status: string
  period_year: number
  period_month: number
  payment_date: string
  calculation_params: unknown
  is_correction: boolean | null
  paid_at: string | null
}

async function count(query: PromiseLike<{ count: number | null; error: unknown }>): Promise<number> {
  const { count: n, error } = await query
  if (error) throw error
  return n ?? 0
}

/**
 * The company's cycle today: the runs of the last months, each with what the
 * checklist reads (the roster's calculation, the payslips sent, the AGI
 * filed), and what waits on the employer. Throws on a read error.
 */
export async function loadPayrollCycle(
  supabase: SupabaseClient,
  companyId: string,
  now: Date = new Date(),
): Promise<PayrollCycle> {
  const today = todayIsoStockholm(now)
  const since = addDaysIso(today, -CYCLE_LOOKBACK_DAYS)

  const [settingsResult, runsResult, absence, hours, payInputs, logins] = await Promise.all([
    supabase
      .from('company_settings')
      // Every column: the automatic run's (migration 20261213201000) is read
      // where it exists, so a database without it still answers the cycle.
      .select('*')
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase
      .from('salary_runs')
      .select(
        'id, status, period_year, period_month, payment_date, calculation_params, is_correction, paid_at, total_gross, total_tax, total_net, total_avgifter, total_vacation_accrual',
      )
      .eq('company_id', companyId)
      .neq('status', 'corrected')
      .gte('payment_date', since)
      .order('payment_date', { ascending: true })
      .limit(12),
    count(
      supabase
        .from('employee_absence_requests')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .in('status', ['pending', 'approving']),
    ),
    count(
      supabase
        .from('employee_worked_hours_reports')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .in('status', ['pending', 'approving']),
    ),
    count(
      supabase
        .from('employee_pay_input_reports')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .in('status', ['pending', 'approving']),
    ),
    count(
      supabase
        .from('employee_logins')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        // Employees only: the login of a person who just reports expenses is no part of payroll.
        .not('employee_id', 'is', null)
        .not('accepted_at', 'is', null)
        .is('revoked_at', null),
    ),
  ])
  if (settingsResult.error) throw settingsResult.error
  if (runsResult.error) throw runsResult.error
  const settings = settingsResult.data as {
    salary_pay_day: number | null
    vat_registered: boolean | null
    vat_taxable_base_over_40m: boolean | null
    salary_auto_run_days_before?: number | null
  } | null
  const rows = (runsResult.data ?? []) as RunRow[]
  const notPaidOut = await countSalariesNotPaidOut(supabase, companyId, rows, today)

  const runs: CycleRun[] = await Promise.all(
    rows.map(async (row) => {
      const agiPeriod = agiReportingPeriod(row)
      const employeesOnRun = () =>
        supabase
          .from('salary_run_employees')
          .select('id', { count: 'exact', head: true })
          .eq('company_id', companyId)
          .eq('salary_run_id', row.id)
      const [onRun, uncalculated, deliveries, declaration] = await Promise.all([
        count(employeesOnRun()),
        count(employeesOnRun().is('calculation_breakdown', null)),
        supabase
          .from('salary_payslip_deliveries')
          .select('employee_id, status, sent_at')
          .eq('company_id', companyId)
          .eq('salary_run_id', row.id)
          .order('sent_at', { ascending: false }),
        supabase
          .from('agi_declarations')
          .select('status')
          .eq('company_id', companyId)
          .eq('period_year', agiPeriod.periodYear)
          .eq('period_month', agiPeriod.periodMonth)
          .maybeSingle(),
      ])
      if (deliveries.error) throw deliveries.error
      if (declaration.error) throw declaration.error
      // The latest delivery per employee, as the run page counts them.
      const latest = new Map<string, string>()
      for (const d of (deliveries.data ?? []) as Array<{ employee_id: string; status: string }>) {
        if (!latest.has(d.employee_id)) latest.set(d.employee_id, d.status)
      }
      let sent = 0
      let failed = 0
      for (const s of latest.values()) {
        if (isPayslipSentStatus(s)) sent++
        else if (s !== 'skipped') failed++
      }
      const filed = await agiPeriodFiled(supabase, companyId, agiPeriod, declaration.data as { status: string } | null)
      if (!filed.ok) throw filed.error
      let agiFiled = filed.filed
      if (!agiFiled && !row.is_correction) {
        const marked = await agiPeriodMarkedFiled(supabase, companyId, agiPeriod, row.paid_at)
        if (!marked.ok) throw marked.error
        agiFiled = marked.marked
      }
      return {
        ...row,
        roster_rows: onRun,
        uncalculated_rows: uncalculated,
        payslips: { sent, failed },
        salaries_not_paid_out: notPaidOut.get(row.id) ?? 0,
        agi_filed: agiFiled,
      }
    }),
  )

  const facts: CycleFacts = {
    today,
    payDay: settings?.salary_pay_day ?? null,
    runs,
    waiting: {
      absence_requests: absence,
      worked_hours_reports: hours,
      pay_input_reports: payInputs,
      employees_with_login: logins,
    },
    taxSettings: {
      vat_registered: settings?.vat_registered === true,
      vat_taxable_base_over_40m: settings?.vat_taxable_base_over_40m === true,
    },
    autoRunDaysBefore: settings?.salary_auto_run_days_before ?? null,
  }
  // The AGI month is the cycle's own (its payout month); with Ägarskuld on,
  // its kontoförd ränta, credited on the payment date, is a step before the
  // declaration.
  const cycle = buildPayrollCycle(facts)
  const agiPeriod = agiReportingPeriod({ payment_date: cycle.payment_date, ...cycle.period })
  const interest = await ownerInterestForAgiPeriod(supabase, companyId, agiPeriod.periodYear, agiPeriod.periodMonth, today, cycle.payment_date)
  if (!interest.enabled) return cycle
  return buildPayrollCycle({ ...facts, ownerInterest: { pending: interest.pending } })
}
