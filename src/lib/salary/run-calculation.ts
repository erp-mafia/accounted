/**
 * Shared salary-calculation orchestration.
 *
 * Both the internal dashboard route (`POST /api/salary/runs/{id}/calculate`)
 * and the v1 public route (`POST /api/v1/companies/{companyId}/salary-runs/{id}/calculate`)
 * call this helper. It performs every side effect the dashboard's calculate
 * step did: load config + employees + tax tables, derive absence / benefits
 * / worked-hours, run the engine per employee, write line items + run-employee
 * results + run totals + calculation_params.
 *
 * The function returns a discriminated result rather than a NextResponse so
 * either caller can wrap it in their own response envelope (internal uses
 * `errorResponseFromCode`; v1 uses `v1ErrorResponseFromCode`).
 *
 * Strict-mode: the function aborts at the FIRST per-employee failure. There
 * is no partial-state recovery: either every employee succeeds and the run
 * gets its aggregated totals + updated row, or the caller receives an error
 * and the run remains in `draft`. This matches the dashboard's behaviour and
 * is required for BFL 5 kap: a half-calculated run that later advances to
 * `review` would post a wrong verifikation when `:book` runs.
 *
 * Query shape: the inputs are read once per run (not once per employee),
 * every employee is priced in memory, and only then are the derived rows
 * written: one delete per kind of derived row and one insert for all of
 * them, then one update per roster row with only the computed columns. A
 * refusal therefore writes nothing.
 *
 * The save holds to what was read. A write to an input clears the
 * calculation before it writes (invalidate-calculation.ts), but a
 * calculation that read the inputs before that clear used to write its
 * breakdown back after it, and the run read as current with figures from the
 * inputs as they were. The roster is read first, before any other input, and
 * each roster row is written only while its updated_at is still the one read
 * then. Every write clears again after it writes, and a clear moves
 * updated_at (the sre_updated_at trigger): a write that lands after any read
 * of the calculation is followed by a clear after that read, so the
 * calculation is refused, or, when it saved first, its run is left stale
 * until it is calculated again.
 *
 * And the save is one calculation's from its first write to its last. It
 * begins (begin_salary_run_save, step 9-) only while the run is still a
 * draft and the roster is as read, holding the run with a save token; each
 * write names the token and is refused once another save has taken the run
 * over, and the run totals, written last, clear it. Approval refuses a run
 * while a save holds it: a draft approved from draft (the MCP tools) is
 * approved before the save begins, which then refuses, or after its last
 * write, never in between.
 *
 * The function does NOT advance the salary_runs status. That's the route's
 * responsibility: the dashboard leaves the run in `draft` (an explicit
 * `/review` verb does the freeze), while v1 collapses calculate+review into
 * a single verb. Routes layer the status transition on top of this result.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { calculateSalary, monthlyBaseSalary, type CalculationLineItem, type CalculationStep } from './calculation-engine'
import { SalaryCalculationPolicySchema } from './calculation-policy'
import { VACATION_LIABILITY_METHOD_PARAM, vacationLiabilityMethodFrom } from './vacation-liability-method'
import {
  DERIVED_ABSENCE_TYPES,
  DERIVED_PREMIUM_TYPES,
  isCalculatedLine,
  VACATION_COMPENSATION_SOURCE,
  VACATION_PAY_SOURCE,
} from './calculated-line-items'
import { OneOffTaxAllocationError, validateOneOffTaxLine } from './one-off-tax'
import {
  benefitPaymentRefusalDetails,
  collectDescribedLines,
  describeDoubleBenefitAdjustments,
  doubleBenefitAdjustmentWarning,
  resolveTaxableBenefits,
} from './benefit-payments'
import { benefitsOnPayday } from './benefits'
import {
  loadPayrollConfig,
  PayrollConfigMissingError,
  serializePayrollConfig,
  type PayrollConfig,
} from './payroll-config'
import { agiReportingPeriod, formatAgiPeriodDashed } from './agi/reporting-period'
import { fetchAllTaxTableRatesForRun, TaxTableUnavailableError } from './tax-tables'
import { rdDeductionSnapshot } from './rd-deduction'
import { monthsWithoutRdHours, rdMonthWarnings, type RdMonthPayslip } from './rd-month'
import { rdMonthAnswer, rdMonthCounts } from './rd-month-answers'
import { regionalSupportSnapshot, supportAreaChanges, worksInSupportArea } from './regional-support'
import {
  AbsenceInputError,
  deriveEmployeeAbsence,
  loadRunAbsence,
  loadUnreadAbsence,
  loadVacationWeekRows,
  type DerivedLineItem,
} from './derive-absence-line-items'
import { isEmptyDeviationWindow, monthWindow, payslipPaidDays, runDeviationWindow, type RunDeviationSource } from './deviation-period'
import {
  calendarHoursGoneWarning,
  enteredHoursReplacedWarning,
  enteredHoursWithoutDeviationsWarning,
  calendarSumToRecord,
  HOURS_FROM_CALENDAR_PARAM,
  holdsCalendarSum,
  hoursFromCalendarOf,
  isEnteredTotal,
  type BilingualWarning,
  type CalendarHoursGone,
  type EnteredHoursPaidWithoutDeviations,
  type EnteredHoursReplacedByCalendar,
} from './entered-hours-warnings'
import { lastYearsTaxTables, lastYearsTaxTableWarning, type LastYearsTaxTable } from './last-years-tax-table'
import { describeLateDates, isHandDeductionLine, lateDayReaderRunIds, lateDaysSuffix, lineDatesSuffix, registerRowReadByRun } from './late-days'
import type { MoneyLineItemType } from './account-mapping'
import { RECURRING_TEXT_SORT_ORDER, isTextRow } from './text-rows'
import { computePremiums, premiumPayBasis } from './shift-premium-engine'
import { premiumDaysWarnings, type PremiumDaysToCheck } from './premium-day-warnings'
import { unreadAbsenceWarning } from './unread-absence'
import { getCompanyEntityType } from '@/lib/company/context'
import { paysSportsCompensation } from '@/lib/company/entity-type'
import { multiplyOre, roundOre, sumOre } from '@/lib/money'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { withTimeout } from '@/lib/utils'
import { adjustedToNoAvgiftUnderlag, isFSkattPayslip } from './declared-avgifter'
import { effectiveRow } from './effective-figures'
import { vacationAccrualAvgifter } from './vacation-avgifter'
import { rowsTheSwapTakesOver, rowTheSwapTakesOverMessage, runMonthlySalaryFor, swapBaseSalaryLine } from './base-salary-line'
import { calculationClearedColumn } from './invalidate-calculation'
import { isLastYearsCarBenefit, lastYearsCarBenefitWarning } from './last-years-car-benefit'
import { heldToSave, heldToSaveOf, onlyOpenRuns, saveTakenOver } from './open-run'
import { isBaseSalaryDisplayLine, lineTypesWithRole, payslipLineFlags, pricedPayType, pricedRateAndDegree, type PayslipLineFlags } from './line-item-roles'
import { loadCompanyPayTypes, pricePayInput, type PayInputPayType } from './pay-inputs'
import { computePriorYtd, loadOpeningBalances } from './ytd'
import { needsTaxTable } from './tax-table-rule'
import {
  SPORTS_COMPENSATION_CATEGORY,
  SPORTS_COMPENSATION_CORRECT_EARLIER,
  SPORTS_COMPENSATION_FORM_ERROR,
  reachesSportsCompensationLimit,
  sportsCompensationLimit,
} from './sports-compensation'
import { sportsCompensationYearPay, type SportsCompensationYear } from './sports-compensation-year'
import { FOREIGN_SOCIAL_INSURANCE_CATEGORY, certificateCoverage, otherDaysPaidFor } from './foreign-social-insurance'
import { dailyDivisor, degreeAdjustedMonthlySalary, scheduledHoursPerDay } from './work-schedule'
import { paidDaysPerDayOff, roundPaidDays } from './vacation-net-days'
import { resolveVacationPayRate } from './vacation-pay-rate'
import { getVacationYearBounds, getVacationYearStart, type VacationYearBasis } from './vacation-year'
import {
  loadVariablePayRuns,
  payslipVariableVacationPay,
  variableVacationPayEarnedOn,
  previousVacationYearStart,
  paidWithSalaryIssue,
  paidWithSalaryIssueMessage,
  sammaloneVariablePay,
  vacationYearLabel,
  variableVacationPaidWithSalary,
  type VariablePayRun,
} from './variable-vacation-pay'
import { vaxaStodRefundWarning } from './vaxa-stod'
import {
  GIVEN_ABSENCE_HOURLY_RATE_MISSING_MESSAGE,
  GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE,
  GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE_EN,
  givenHourlyAbsenceDeductionRows,
  isExternalPayLinesRun,
  splitGivenLeaveAtVacationCap,
} from './external-pay-lines'
import {
  deriveVacationDaysPay,
  loadProcentregelnBasisPayslips,
  paidLikeDaysOff,
  procentregelnDayValue,
  vacationDaysOff,
  type ProcentregelnBasisPayslip,
} from './vacation-days-pay'
import { registerVacationDays, type RegisterVacationDays } from './register-vacation-days'
import {
  calendarVacationWarnings,
  emptyCalendarVacationNotes,
  noteCountedVacation,
  noteOverdrawn,
  paidDaysLeftBefore,
  paidPoolDaysOff,
} from './calendar-vacation-notes'
import { hasPaidVacationDays } from './payslips/vacation-balance-snapshot'
import type { OpenBalanceDays } from './vacation-balance'
import { deriveOpenVacationLedgerRows } from './vacation-ledger'
import type { WorkedDayShift } from './shift-premium-engine'
import type { WorkedShift } from './worked-shifts'
import type { Logger } from '@/lib/logger'
import type { SalaryLineItemType, ShiftPremiumRule, ShiftPremiumItemType } from '@/types'

/** Benefit-type → line-item-type mapping for the derived benefit rows. */
const BENEFIT_TYPE_TO_LINE_ITEM: Record<string, MoneyLineItemType> = {
  bike: 'benefit_bike',
  car: 'benefit_car',
  meals: 'benefit_meals',
  housing: 'benefit_housing',
  wellness: 'benefit_wellness',
  other: 'benefit_other',
}

/** Added to a vacation pay refusal when the days come from the payroll calendar (8e0). */
const CALENDAR_VACATION_HINT_SV =
  ' Semestern är registrerad i lönekalendern: ta bort den där om du i stället lägger in dagarna som en semesterrad på lönebeskedet.'
const CALENDAR_VACATION_HINT_EN =
  ' The vacation is registered in the payroll calendar: remove it there if you put the days on a vacation line on the payslip instead.'

/** Ends both warnings about a correction with another F-skatt answer than the month it corrects (step 11). */
const F_SKATT_CHANGED_SINCE_CORRECTED: BilingualWarning = {
  sv:
    'Med F-skatt beräknas varken skatteavdrag eller arbetsgivaravgifter, så skatten, arbetsgivaravgifterna och beloppet som betalas ut kan skilja sig från månaden som rättas. ' +
    'Rättelsen läser Skatteform på den anställda som den är i dag. Stämmer den inte för månaden som rättas, ändra den och beräkna om.',
  en:
    'With F-skatt neither tax withholding nor employer contributions are calculated, so the tax, the employer contributions and the amount paid out can differ from the month being corrected. ' +
    'The correction reads Tax status on the employee as it is today. If it is not right for the month being corrected, change it and calculate again.',
}

/** How long the run waits for Skatteverket's kommun rates, which only a warning needs (step 5). */
const LAST_YEARS_TAX_TABLES_WAIT_MS = 5_000

/** Roster row updates in flight at once (step 9e). */
const ROSTER_WRITE_CONCURRENCY = 10

/** What the run being corrected says about idrottsersättning, an A1 certificate, F-skatt and standing rows, per payslip. */
interface CorrectedPayslipRow {
  employee_id: string
  taxable_income: number | null
  avgifter_basis: number | null
  avgifter_category: string | null
  avgifter_basis_override: number | null
  line_items?: Array<{
    item_type: string
    description: string
    source_benefit_id: string | null
    source_recurring_line_id: string | null
  }> | null
}

/** What a correction compares its own calculation of a payslip with. */
interface CorrectedPayslip {
  wasSports: boolean
  wasForeignInsured: boolean
  hadAvgifter: boolean
  /** Whether the pay was calculated with F-skatt; null without pay, when the payslip does not tell (isFSkattPayslip). */
  paidWithFSkatt: boolean | null
  /** The rows derived from the employee's benefits and standing rows. */
  standingRows: Array<{ sourceId: string; description: string }>
}

function correctedPayslip(row: CorrectedPayslipRow): CorrectedPayslip {
  const wasSports = row.avgifter_category === SPORTS_COMPENSATION_CATEGORY
  const wasForeignInsured = row.avgifter_category === FOREIGN_SOCIAL_INSURANCE_CATEGORY
  const readsFSkatt = isFSkattPayslip(row)
  return {
    wasSports,
    wasForeignInsured,
    hadAvgifter: !wasSports && !wasForeignInsured && !readsFSkatt && row.avgifter_basis_override !== 0,
    paidWithFSkatt: Number(row.taxable_income) === 0 ? null : readsFSkatt,
    standingRows: (row.line_items ?? []).flatMap((li) => {
      const sourceId = li.source_benefit_id ?? li.source_recurring_line_id
      // A text row carries words only: nothing is missing without it.
      return sourceId && li.item_type !== 'text' ? [{ sourceId, description: li.description }] : []
    }),
  }
}

/** The input rows the loop reads, carrying employee_id so one read serves the roster. */
interface WorkedDayRow {
  employee_id: string
  hours: number
  work_date: string
  start_time: string | null
  end_time: string | null
  shifts: WorkedShift[] | null
  carried_to_run_id: string | null
}

/** The absence type a derived absence line prices. */
const DERIVED_LINE_ABSENCE_TYPE: Record<DerivedLineItem['item_type'], string> = {
  sick_karens: 'sick',
  sick_day2_14: 'sick',
  sick_day15_plus: 'sick',
  vab: 'vab',
  parental_leave: 'parental',
  unpaid_leave: 'unpaid_leave',
}
/** The registered days a row sent in finished pays for: the hours worked, or an absence type. The rest say nothing of it. */
const SENT_ROW_KIND: Partial<Record<SalaryLineItemType, string>> = {
  ...DERIVED_LINE_ABSENCE_TYPE,
  vacation: 'vacation',
  hourly_salary: 'worked',
  overtime: 'worked',
  ...Object.fromEntries(DERIVED_PREMIUM_TYPES.map((type) => [type, 'worked'])),
}
const SENT_ROW_KINDS = new Set(Object.values(SENT_ROW_KIND))
/** The absence types a run whose pay lines are given still reads from the register, by their Swedish name. */
const REGISTER_READ_ABSENCE_LABELS = new Map([
  ['sick', 'sjukfrånvaro'],
  ['vab', 'VAB'],
  ['parental', 'föräldraledighet'],
])
interface BenefitRow {
  id: string
  employee_id: string
  benefit_type: string
  description: string
  monthly_value: number
  valid_to: string | null
  metadata: Record<string, unknown> | null
  updated_at: string | null
}
/** A row of the pay-input register as the calculation reads it (lib/salary/pay-inputs.ts). */
interface PayInputCalcRow {
  id: string
  employee_id: string
  pay_type_id: string
  input_date: string
  quantity: number | string | null
  unit_price: number | string | null
  amount: number | string | null
  description: string | null
  dimensions: Record<string, string> | null
  carried_to_run_id: string | null
}

function numberOrNull(value: number | string | null): number | null {
  if (value === null) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

interface RecurringRow {
  id: string
  employee_id: string
  item_type: string
  description: string
  amount: number
  account_number: string | null
  /** On a net_deduction_benefit_payment line: the benefit it pays for. */
  benefit_type?: string | null
  valid_to: string | null
}

/** A payslip row as the engine takes it. */
function engineLine(
  row: PayslipLineFlags & {
    item_type: string
    amount: number
    one_off_tax_percent?: number | null
    benefit_type?: string | null
    settles_variable_vacation_pay?: boolean | null
  },
): CalculationLineItem {
  return {
    itemType: row.item_type as SalaryLineItemType,
    amount: row.amount,
    isTaxable: row.is_taxable,
    isAvgiftBasis: row.is_avgift_basis,
    isVacationBasis: row.is_vacation_basis,
    isGrossDeduction: row.is_gross_deduction,
    isNetDeduction: row.is_net_deduction,
    oneOffTaxPercent: row.one_off_tax_percent ?? null,
    benefitType: row.benefit_type ?? null,
    // Stored, not derived: the operator's word (variable-vacation-pay.ts).
    ...(row.settles_variable_vacation_pay === true ? { settlesVariableVacationPay: true } : {}),
  }
}

function groupByEmployee<T extends { employee_id: string }>(rows: T[]): Map<string, T[]> {
  const byEmployee = new Map<string, T[]>()
  for (const row of rows) {
    const group = byEmployee.get(row.employee_id)
    if (group) group.push(row)
    else byEmployee.set(row.employee_id, [row])
  }
  return byEmployee
}

/** A paginated read's failure (fetchAllRows throws), in the shape a PostgREST error has. */
function databaseError(err: unknown): RunSalaryCalculationResult {
  const source = (err ?? {}) as { message?: string; code?: string; details?: string; hint?: string }
  return {
    ok: false,
    code: 'DATABASE_ERROR',
    details: { message: source.message, code: source.code, details: source.details, hint: source.hint },
  }
}

export interface RunSalaryCalculationArgs {
  supabase: SupabaseClient
  companyId: string
  salaryRunId: string
  log: Logger
  requestId: string
}

export type RunSalaryCalculationResult =
  | {
      ok: true
      run: Record<string, unknown>
      /** Non-blocking notes for whoever approves the run, in Swedish. */
      warnings: string[]
      /**
       * The same warnings in the same order, in English where a warning has
       * an English text; the others repeat the Swedish one. Set by every
       * calculation, for the run page in English and the v1 API.
       */
      warningsEn?: string[]
    }
  | {
      ok: false
      code: string
      details?: unknown
      /**
       * The refusal's own sentences, for a code whose message names the
       * employees and what to do (thrown_message_sv in the registry). The
       * doors pass them on: errorResponseFromCode, v1ErrorResponseFromCode
       * and the MCP tool.
       */
      messageSv?: string
      messageEn?: string
    }

/**
 * Run the per-employee calculation for a salary run.
 *
 * Preconditions enforced inside:
 *   - salary_runs row exists, is owned by `companyId`, and is in `draft` status
 *   - at least one salary_run_employee row exists for the run
 *   - every employee has a valid salary amount + tax configuration
 *   - every needed tax table is fetchable from Skatteverket (or local fallback)
 *
 * Returns the updated salary_runs row + warnings on success. Returns a
 * structured `{ ok: false; code; details? }` on any failure. The caller is
 * responsible for converting that to its response envelope.
 */
export async function runSalaryCalculation(
  args: RunSalaryCalculationArgs,
): Promise<RunSalaryCalculationResult> {
  const { supabase, companyId, salaryRunId: id, log, requestId } = args
  const opLog = log.child({ salaryRunId: id })

  // 0. The roster first: `salary_run_employees` joined with employees + line
  //    items. Each row's updated_at as read here, before any other input, is
  //    what its save holds to (step 9e), so a write that clears the
  //    calculation after any read below is never saved over.
  // Defense-in-depth: filter by company_id too even though salary_run_id is a
  // foreign key. RLS already constrains the table per-company, but per
  // CLAUDE.md every query carries the company_id filter explicitly so a
  // future RLS lapse can't surface cross-tenant rows.
  const { data: runEmployeesData, error: empError } = await supabase
    .from('salary_run_employees')
    .select('*, employee:employees(*), line_items:salary_line_items(*)')
    .eq('salary_run_id', id)
    .eq('company_id', companyId)

  if (empError) {
    return { ok: false, code: 'DATABASE_ERROR', details: empError }
  }

  // 1. Precondition: run exists, owned by company, is in draft status.
  const { data: run, error: runError } = await supabase
    .from('salary_runs')
    .select('*')
    .eq('id', id)
    .eq('company_id', companyId)
    .maybeSingle()

  if (runError && runError.code !== '22P02') return { ok: false, code: 'DATABASE_ERROR', details: runError }
  if (!run) {
    return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  }
  if (run.status !== 'draft') {
    return {
      ok: false,
      code: 'SALARY_RUN_CALCULATE_FAILED',
      details: { currentStatus: run.status, reason: 'not_draft' },
    }
  }

  const paymentYear = parseInt(run.payment_date.split('-')[0])
  // The run's pay lines come finished from another system
  // (lib/salary/external-pay-lines.ts): nothing below derives a pay row, and
  // Step 1 takes the base pay from the employee's own Grundlön or Timlön rows.
  const payLinesAsGiven = isExternalPayLinesRun(run)

  // 2. Load year config. A year without rates is a known state (the row ships
  //    when the figures are official), reported by name like a missing tax
  //    table; anything else is a real failure and propagates.
  let config: PayrollConfig
  try {
    config = await loadPayrollConfig(supabase, paymentYear)
  } catch (err) {
    if (err instanceof PayrollConfigMissingError) {
      return { ok: false, code: err.code, details: { paymentYear } }
    }
    throw err
  }

  // 2b. Company-level öresavrundning toggle: round each net payout up to a
  //     whole krona (banks that reject öre in salary files). maybeSingle: a
  //     company without a settings row keeps the default (off).
  //     The same row carries the calculation conventions
  //     (lib/salary/calculation-policy.ts); a missing row or an empty object
  //     is every default, which is the historical engine. An unparseable
  //     policy (only reachable by direct SQL: the API validates on write)
  //     refuses the run rather than silently calculating on defaults.
  const { data: companySettings, error: settingsError } = await supabase
    .from('company_settings')
    .select('entity_type, salary_net_rounding, salary_calculation_policy, salary_vacation_year_basis, salary_regional_support, salary_vacation_liability_method')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) {
    return { ok: false, code: 'DATABASE_ERROR', details: settingsError }
  }
  const roundNetToWholeKrona = companySettings?.salary_net_rounding === true
  // Semesterår boundaries for the variable vacation pay (step 7c), read the
  // way getVacationYearBasis reads them: anything but statutory is calendar.
  const vacationYearBasis: VacationYearBasis =
    companySettings?.salary_vacation_year_basis === 'statutory_apr_mar' ? 'statutory_apr_mar' : 'calendar'
  const policyParse = SalaryCalculationPolicySchema.safeParse(companySettings?.salary_calculation_policy ?? {})
  if (!policyParse.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: {
        reason: 'salary_calculation_policy_invalid',
        issues: policyParse.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      },
    }
  }
  const calculationPolicy = policyParse.data
  // Regionalt stöd (regional-support.ts, PH 208): the company attests work
  // at a fast driftställe in a stödområde, and each employee's own tick says
  // who works there. Frozen into the snapshot below so the run's booking and
  // AGI read the answers it was calculated with.
  const regionalSupport = companySettings?.salary_regional_support === true
  // How the run's vacation verifikat books the semesterlöneskuld
  // (vacation-liability-remeasure.ts): frozen like the conventions, so the
  // journal preview the run is approved on and the booking agree.
  const remeasureVacationLiability =
    vacationLiabilityMethodFrom((companySettings as { salary_vacation_liability_method?: unknown } | null)?.salary_vacation_liability_method) ===
    'remeasure'

  // 3. The roster, read in step 0.
  // An empty roster is valid: a registered employer must still file a
  // nolldeklaration (HU-only AGI) for months without payroll. Calculation
  // then yields all-zero totals plus a frozen calculation_params snapshot,
  // and every downstream loop simply iterates zero times.
  // Each employee as this run prices them: a correction keeps the pay type
  // the corrected month was paid on (line-item-roles.ts pricedPayType), and
  // the hourly rate and employment degree it was priced on where the paid
  // payslip saved them (pricedRateAndDegree), so every step below reads
  // those and no later change on the employee.
  const pricedFromEmployeeToday: string[] = []
  const runEmployees = (runEmployeesData ?? []).map((sre) => {
    if (!sre.employee) return sre
    const priced = pricedRateAndDegree(run, sre, sre.employee)
    if (priced.fromEmployeeToday) pricedFromEmployeeToday.push(`${sre.employee.first_name} ${sre.employee.last_name}`)
    return {
      ...sre,
      employee: {
        ...sre.employee,
        salary_type: pricedPayType(run, sre.salary_type, sre.employee.salary_type),
        hourly_rate: priced.hourlyRate,
        employment_degree: priced.employmentDegree,
      },
    }
  })
  const supportAreaEmployeeIds = runEmployees
    .filter((sre) => sre.employee && worksInSupportArea(sre.employee))
    .map((sre) => sre.employee_id as string)
  const supportSnapshot = regionalSupportSnapshot(regionalSupport, supportAreaEmployeeIds)
  // The month's own answer decides, never the employee's tick (rd-month.ts).
  const payoutMonth = formatAgiPeriodDashed(agiReportingPeriod(run))
  const rdEmployeeIds = runEmployees
    .filter((sre) => sre.employee && rdMonthCounts(rdMonthAnswer(sre, payoutMonth)))
    .map((sre) => sre.employee_id as string)
  const rdSnapshot = rdDeductionSnapshot(run.payment_date, rdEmployeeIds)
  const rdMonthsMissing = await monthsWithoutRdHours(
    supabase,
    companyId,
    run.payment_date,
    runEmployees
      .filter((sre) => rdMonthAnswer(sre, payoutMonth) === 'four_months_before')
      .map((sre) => sre.employee_id as string),
  )
  if (!rdMonthsMissing.ok) return { ok: false, code: 'DATABASE_ERROR', details: rdMonthsMissing.error }
  // A correction answers with today's ticks and tax status for the month it corrects.
  let supportChangedSinceCorrected: string[] = []
  const correctedPayslips = new Map<string, CorrectedPayslip>()
  const correctedRunId = (run as { corrects_run_id?: string | null }).corrects_run_id
  if (correctedRunId) {
    const { data: corrected, error: correctedError } = await supabase
      .from('salary_runs')
      .select('calculation_params, rows:salary_run_employees(employee_id, taxable_income, avgifter_basis, avgifter_category, avgifter_basis_override, line_items:salary_line_items(item_type, description, source_benefit_id, source_recurring_line_id))')
      .eq('id', correctedRunId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (correctedError) return { ok: false, code: 'DATABASE_ERROR', details: { reason: correctedError.message } }
    if (corrected) {
      const changed = new Set(supportAreaChanges(corrected as Parameters<typeof supportAreaChanges>[0], supportSnapshot))
      supportChangedSinceCorrected = runEmployees
        .filter((sre) => sre.employee && changed.has(sre.employee_id as string))
        .map((sre) => `${sre.employee.first_name} ${sre.employee.last_name}`)
      const rows = (corrected as { rows?: CorrectedPayslipRow[] | null }).rows ?? []
      for (const row of rows) correctedPayslips.set(row.employee_id, correctedPayslip(row))
    }
  }

  // 4. Pre-calculation validation: ensure every employee has the data the
  //    engine needs. We accumulate ALL errors so the caller sees a complete
  //    list rather than fixing one and discovering the next on the retry.
  const validationErrors: string[] = []
  // The tick outlives a change of the company's legal form: checked here too,
  // not only when it is saved (employee-commands.ts).
  const companyPaysSports = paysSportsCompensation(
    companySettings?.entity_type ?? (await getCompanyEntityType(supabase, companyId)),
  )
  for (const sre of runEmployees) {
    const emp = sre.employee
    if (!emp) continue
    const name = `${emp.first_name} ${emp.last_name}`

    // A per-run monthly salary of 0 is allowed: it represents an intentional
    // nollkörning (the user edited this month's salary down to 0). Only a
    // negative value is rejected. New employees still require monthly_salary > 0
    // at creation (CreateEmployeeSchema), so a stray 0 cannot arise by accident.
    if (emp.salary_type === 'monthly' && sre.monthly_salary < 0) {
      validationErrors.push(`${name}: Månadslön kan inte vara negativ`)
    }
    // Given lines carry the hourly pay themselves: the timlön is read only for
    // the semesterlönegrundande hours of registered absence.
    if (emp.salary_type === 'hourly' && !payLinesAsGiven && (!emp.hourly_rate || emp.hourly_rate <= 0)) {
      validationErrors.push(`${name}: Timlön saknas eller är 0`)
    }
    if (!companyPaysSports && emp.sports_compensation === true) {
      validationErrors.push(`${name}: ${SPORTS_COMPENSATION_FORM_ERROR}. Ta bort markeringen Idrottsersättning på den anställda`)
    }
    if (needsTaxTable(emp) && !emp.tax_table_number) {
      validationErrors.push(`${name}: Skattetabell saknas (krävs för A-skatt)`)
    }
    // Engångsskatt lines were validated when written, but the DB CHECK is
    // the only gate for rows that arrived another way. Same reason: name the
    // line here rather than let the engine throw.
    for (const li of (sre.line_items || []) as Array<Record<string, unknown>>) {
      const oneOffError = validateOneOffTaxLine({
        one_off_tax_percent: li.one_off_tax_percent as number | null | undefined,
        item_type: li.item_type as string,
        amount: li.amount as number,
        is_taxable: li.is_taxable as boolean,
        is_gross_deduction: li.is_gross_deduction as boolean,
        is_net_deduction: li.is_net_deduction as boolean,
      })
      if (oneOffError) validationErrors.push(`${name}: ${li.description as string}: ${oneOffError}`)
    }
  }
  if (validationErrors.length > 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { issues: validationErrors, reason: 'employee_data_incomplete' },
    }
  }

  // 4b. A payslip whose pay type step 9a will swap, holding a Grundlön or
  //     Timlön row typed as pay on top under the old one: the swap would
  //     make it the display, never paid (base-salary-line.ts
  //     rowsTheSwapTakesOver). Refused by name, as a pay input of that kind
  //     is (8d4). Given lines are never swapped.
  if (!payLinesAsGiven) {
    const takenOver = runEmployees.flatMap((sre) =>
      sre.employee
        ? rowsTheSwapTakesOver((sre.line_items || []) as Array<Record<string, unknown>>, sre.salary_type, sre.employee.salary_type).map(
            (li) => ({ employee: `${sre.employee.first_name} ${sre.employee.last_name}`, line: li, message: rowTheSwapTakesOverMessage(li) }),
          )
        : [],
    )
    if (takenOver.length > 0) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        details: {
          reason: 'pay_type_swap_takes_over_line',
          issues: takenOver.map(({ employee, message }) => `${employee}: ${message.sv}`),
          salary_line_item_ids: takenOver.map(({ line }) => line.id),
        },
        messageSv: takenOver.map(({ employee, message }) => `${employee}: ${message.sv}`).join(' '),
        messageEn: takenOver.map(({ employee, message }) => `${employee}: ${message.en}`).join(' '),
      }
    }
  }

  // 5. Fetch every needed tax table in one batch. The Skatteverket API has
  //    fallback to local data; if both fail TaxTableUnavailableError surfaces
  //    by name: a retryable 503 when the tables could not be fetched, a 409
  //    when Skatteverket has not published the payment year's yet.
  const tableNumbers = [
    ...new Set(
      runEmployees
        // A table on file for idrottsersättning is never read.
        .filter((e) => e.employee?.tax_table_number && e.employee.sports_compensation !== true)
        .map((e) => e.employee.tax_table_number as number),
    ),
  ]
  const columns = [
    ...new Set(
      runEmployees
        .filter((e) => e.employee?.tax_column)
        .map((e) => e.employee.tax_column as number),
    ),
  ]
  // Whose number is last year's for their kommun (the warning in step 11).
  // Asked beside the tables, and never more than a warning: without an answer
  // from Skatteverket in time there is none.
  const tablesLeftFromLastYear = withTimeout(
    lastYearsTaxTables(runEmployees.flatMap((sre) => (sre.employee ? [sre.employee] : [])), run.payment_date),
    LAST_YEARS_TAX_TABLES_WAIT_MS,
  ).catch((err): LastYearsTaxTable[] => {
    opLog.warn('kommun tax tables not read, no warning about last year\'s', { error: err instanceof Error ? err.message : String(err) })
    return []
  })
  let taxRates: Awaited<ReturnType<typeof fetchAllTaxTableRatesForRun>>['rates'] = []
  let taxTableSource: Awaited<ReturnType<typeof fetchAllTaxTableRatesForRun>>['source'] = 'api'
  if (tableNumbers.length > 0) {
    try {
      const result = await fetchAllTaxTableRatesForRun(
        paymentYear,
        tableNumbers,
        columns.length > 0 ? columns : [1],
      )
      taxRates = result.rates
      taxTableSource = result.source
    } catch (err) {
      if (err instanceof TaxTableUnavailableError) {
        return {
          ok: false,
          code: err.notPublished ? 'SALARY_RUN_TAX_TABLE_NOT_PUBLISHED' : 'SALARY_RUN_TAX_TABLE_MISSING',
          details: { reason: err.message, paymentYear, tableNumbers },
        }
      }
      throw err
    }
  }

  // 6. Cutover opening balances (payroll gap-closure 2.2): a company that
  //    switched to Accounted mid-year has YTD state from its previous
  //    payroll system that no run in this system carries. Loaded here
  //    because the karensavdrag adjustment further down reads the same rows.
  const rosterEmployeeIds = runEmployees.map((sre) => sre.employee_id as string)
  const openingByEmployee = new Map<
    string,
    { cutoverDate: string; karensPeriodsAdjustment: number }
  >()

  // 6b. YTD carried into this period (prior counted runs + any pre-cutover
  //     balance). Stored on the roster rows below as the payslip's
  //     "Ackumulerat" block, and refreshed again when the run is approved
  //     and booked: calculating a run before an earlier month is authorized
  //     would otherwise freeze a YTD that is missing that month forever.
  //     YTD is display + reporting only: the per-month tax lookup and the
  //     per-month avgifter caps never read it.
  //
  //     A failed read throws rather than yielding an empty carry-in. Silently
  //     dropping every prior month (and, from the same rows, the karensavdrag
  //     adjustment that reaches sjuklön) is worse than failing the
  //     calculation, and matches how this function treats every other query
  //     error.
  let ytdByEmployee: Map<string, { gross: number; tax: number; net: number | null }>
  // What the employees paid idrottsersättning, now or earlier in the year,
  // have been paid in it, for the limit warnings (step 11).
  let sportsYear: Map<string, SportsCompensationYear>
  try {
    const openingRows = await loadOpeningBalances(supabase, companyId, rosterEmployeeIds)
    for (const opening of openingRows) {
      openingByEmployee.set(opening.employee_id, {
        cutoverDate: opening.cutover_date,
        karensPeriodsAdjustment: opening.karens_periods_adjustment ?? 0,
      })
    }

    ytdByEmployee = await computePriorYtd(supabase, {
      companyId,
      periodYear: run.period_year as number,
      periodMonth: run.period_month as number,
      employeeIds: rosterEmployeeIds,
      openingRows,
    })
    const sportsIds = runEmployees
      .filter((sre) => sre.employee?.sports_compensation === true)
      .map((sre) => sre.employee_id as string)
    sportsYear = await sportsCompensationYearPay(supabase, {
      companyId,
      // Nobody else's earlier pay is looked up where the legal form never pays it.
      employeeIds: companyPaysSports ? rosterEmployeeIds : sportsIds,
      currentIds: sportsIds,
      paymentDate: run.payment_date,
      excludeRunIds: [id, ...(correctedRunId ? [correctedRunId] : [])],
      openingRows,
    })
  } catch (err) {
    return {
      ok: false,
      code: 'DATABASE_ERROR',
      details: { reason: err instanceof Error ? err.message : 'YTD aggregation failed' },
    }
  }

  // 7. Two windows. The pay month (periodStart..periodEnd) prorates the fixed
  //    salary for employments that start or end mid-month. The avvikelseperiod
  //    (deviation.start..deviation.end) is where per-day absence and worked-day
  //    records are read from: the same month by default, the previous month
  //    for companies that run "föregående månads avvikelser". It is snapshotted
  //    on the run at creation; older runs without it fall back to the pay month.
  const periodYear = run.period_year as number
  const periodMonth = run.period_month as number
  const payMonth = monthWindow(periodYear, periodMonth)
  const periodStart = payMonth.start
  const periodEnd = payMonth.end
  const deviation = runDeviationWindow({
    period_year: periodYear,
    period_month: periodMonth,
    deviation_period_start: run.deviation_period_start as string | null | undefined,
    deviation_period_end: run.deviation_period_end as string | null | undefined,
  })

  // 7b. Load active shift_premium_rules once per run. Filtered by company.
  // Inactive rules excluded: the engine also re-checks, but this saves
  // network bytes for companies with many archived rules. Validity is judged
  // by the engine per worked minute (a rule that ended mid-period still pays
  // the days before its valid_to), so it is not filtered here.
  const { data: premiumRulesRaw, error: rulesError } = await supabase
    .from('shift_premium_rules')
    .select('*')
    .eq('company_id', companyId)
    .eq('is_active', true)
  if (rulesError) {
    return { ok: false, code: 'DATABASE_ERROR', details: rulesError }
  }
  // Given lines carry their own OB and övertid: no rule prices a row.
  const premiumRules = payLinesAsGiven ? [] : ((premiumRulesRaw ?? []) as ShiftPremiumRule[])

  // 7c. Everything the per-employee loop reads, read once for the roster:
  //     absence, worked days (hourly employees, or everyone when premium rules
  //     exist), förmåner and recurring lines. In parallel, paginated (a
  //     roster's rows pass PostgREST's 1000-row cap long before an employer
  //     is large) and grouped by employee. A failed absence read propagates
  //     as it always has; the others answer DATABASE_ERROR, checked in that
  //     order whichever finished first.
  const roster = runEmployees.filter((sre) => sre.employee)
  const employeeIds = roster.map((sre) => sre.employee.id as string)
  // Given lines carry the hours too, so nobody's worked days are priced.
  const workedDayEmployeeIds = payLinesAsGiven
    ? []
    : roster
        .filter((sre) => sre.employee.salary_type === 'hourly' || premiumRules.length > 0)
        .map((sre) => sre.employee.id as string)
  // Sammalöneregeln employees: their other payslips from the start of the
  // previous semesterår to the end of the current one, for the semesterlön of
  // the rörliga lönedelar (lib/salary/variable-vacation-pay.ts). Nobody on
  // the rule, no read.
  // Read on a given run too: the calculation accrues that semesterlön from
  // the sent lines, so it is also the one that pays it out (8e1).
  const sammaloneEmployeeIds = roster
    .filter((sre) => sre.employee.vacation_rule === 'sammaloneregeln')
    .map((sre) => sre.employee.id as string)
  const currentVacationYearStart = getVacationYearStart(run.payment_date, vacationYearBasis)
  // Procentregeln employees with paid vacation days to price (Semesterlagen
  // 16 b §, lib/salary/vacation-days-pay.ts): their payslips of the year
  // before the current one, the year the semesterlön is 12 % of. Nobody with
  // such days, no read.
  const procentregelnBasisEmployeeIds = roster
    .filter(
      (sre) =>
        !payLinesAsGiven &&
        sre.employee.vacation_rule === 'procentregeln' &&
        paidLikeDaysOff(vacationDaysOff((sre.line_items || []) as Array<Record<string, unknown>>)) > 0,
    )
    .map((sre) => sre.employee.id as string)
  // Late days (lib/salary/late-days.ts): register days from an earlier, already
  // paid or declared period carried to this run, or to a run it corrects. The
  // run deducts or pays them like its own days; a day carried elsewhere is
  // never one of this window's days.
  let readerRunIds: string[]
  try {
    readerRunIds = await lateDayReaderRunIds(supabase, companyId, run as { id: string; corrects_run_id?: string | null })
  } catch (err) {
    return { ok: false, code: 'DATABASE_ERROR', details: { reason: err instanceof Error ? err.message : String(err) } }
  }
  const [absenceLoad, workedLoad, benefitsLoad, recurringLoad, variablePayLoad, procentregelnBasisLoad, payInputLoad, unreadAbsenceLoad] = await Promise.allSettled([
    loadRunAbsence(supabase, {
      companyId,
      employeeIds,
      periodStart: deviation.start,
      periodEnd: deviation.end,
      withContext: calculationPolicy.long_leave === 'calendar_after_five_workdays',
      // The VAB and parental 120-date cap counts within the intjänandeår
      // (Semesterlagen 17 a §), which follows the company's semesterår basis.
      earningYearStart: getVacationYearStart(deviation.start, vacationYearBasis),
      readerRunIds,
    }),
    Promise.all([
      workedDayEmployeeIds.length === 0
        ? Promise.resolve<WorkedDayRow[]>([])
        : fetchAllRows<WorkedDayRow>(({ from, to }) =>
            supabase
              .from('salary_worked_days')
              .select('employee_id, hours, work_date, start_time, end_time, shifts, carried_to_run_id')
              .eq('company_id', companyId)
              .in('employee_id', workedDayEmployeeIds)
              .gte('work_date', deviation.start)
              .lte('work_date', deviation.end)
              // (employee_id, work_date) is unique: a total order for paging.
              .order('employee_id')
              .order('work_date')
              .range(from, to),
          ),
      // Every employee's late hours, not only the roster's: hours carried here
      // for an employee no longer on the run have no other reader.
      fetchAllRows<WorkedDayRow>(({ from, to }) =>
        supabase
          .from('salary_worked_days')
          .select('employee_id, hours, work_date, start_time, end_time, shifts, carried_to_run_id')
          .eq('company_id', companyId)
          .in('carried_to_run_id', readerRunIds)
          .order('employee_id')
          .order('work_date')
          .range(from, to),
      ),
    ]).then(([windowRows, lateRows]) => [
      ...windowRows.filter((row) => registerRowReadByRun(row, readerRunIds, true)),
      ...lateRows.filter((row) => row.work_date < deviation.start || row.work_date > deviation.end),
    ]),
    // Read on a given run too, where nothing is derived from them: a
    // registered one the sent lines lack is named in a warning.
    employeeIds.length === 0
      ? Promise.resolve<BenefitRow[]>([])
      : fetchAllRows<BenefitRow>(({ from, to }) =>
          supabase
            .from('employee_benefits')
            .select('id, employee_id, benefit_type, description, monthly_value, valid_to, metadata, updated_at')
            .in('employee_id', employeeIds)
            .eq('company_id', companyId)
            .eq('is_active', true)
            .lte('valid_from', run.payment_date)
            // From the 1st of the month: benefitsOnPayday picks the ones the payday counts.
            .or(`valid_to.is.null,valid_to.gte.${run.payment_date.slice(0, 7)}-01`)
            // Registration order within an employee (the order the rows'
            // sort_order follows); id makes it total for paging.
            .order('created_at')
            .order('id')
            .range(from, to),
        ),
    // valid_to is filtered in JS rather than with a dynamic .or() so the
    // phantom-column scanner can resolve every expression in this query.
    // Every column, not a list: benefit_type (migration 20261028030447) is
    // then simply absent, never a failed calculation, if this code is
    // deployed before the migration is applied.
    employeeIds.length === 0
      ? Promise.resolve<RecurringRow[]>([])
      : fetchAllRows<RecurringRow>(({ from, to }) =>
          supabase
            .from('employee_recurring_lines')
            .select('*')
            .in('employee_id', employeeIds)
            .eq('company_id', companyId)
            .eq('is_active', true)
            .lte('valid_from', run.payment_date)
            .order('created_at')
            .order('id')
            .range(from, to),
        ),
    sammaloneEmployeeIds.length === 0
      ? Promise.resolve(new Map<string, VariablePayRun[]>())
      : loadVariablePayRuns(supabase, {
          companyId,
          employeeIds: sammaloneEmployeeIds,
          from: previousVacationYearStart(currentVacationYearStart),
          to: getVacationYearBounds(currentVacationYearStart).end,
          excludeRunId: id,
        }),
    procentregelnBasisEmployeeIds.length === 0
      ? Promise.resolve(new Map<string, ProcentregelnBasisPayslip[]>())
      : loadProcentregelnBasisPayslips(supabase, {
          companyId,
          employeeIds: procentregelnBasisEmployeeIds,
          from: previousVacationYearStart(currentVacationYearStart),
          to: currentVacationYearStart,
          excludeRunId: id,
        }),
    // Pay inputs (lib/salary/pay-inputs.ts): the roster's rows dated in the
    // window and every employee's rows carried here, read like worked days,
    // with the company's pay types that price them. Given lines carry every
    // pay, so nobody's inputs are priced.
    payLinesAsGiven
      ? Promise.resolve({ rows: [] as PayInputCalcRow[], payTypes: [] as PayInputPayType[] })
      : Promise.all([
          employeeIds.length === 0
            ? Promise.resolve<PayInputCalcRow[]>([])
            : fetchAllRows<PayInputCalcRow>(({ from, to }) =>
                supabase
                  .from('salary_pay_inputs')
                  .select('id, employee_id, pay_type_id, input_date, quantity, unit_price, amount, description, dimensions, carried_to_run_id')
                  .eq('company_id', companyId)
                  .in('employee_id', employeeIds)
                  .gte('input_date', deviation.start)
                  .lte('input_date', deviation.end)
                  // Registration order within an employee; id makes it total for paging.
                  .order('employee_id')
                  .order('input_date')
                  .order('id')
                  .range(from, to),
              ),
          fetchAllRows<PayInputCalcRow>(({ from, to }) =>
            supabase
              .from('salary_pay_inputs')
              .select('id, employee_id, pay_type_id, input_date, quantity, unit_price, amount, description, dimensions, carried_to_run_id')
              .eq('company_id', companyId)
              .in('carried_to_run_id', readerRunIds)
              .order('employee_id')
              .order('input_date')
              .order('id')
              .range(from, to),
          ),
          loadCompanyPayTypes(supabase, companyId),
        ]).then(([windowRows, lateRows, payTypes]) => {
          if (!payTypes.ok) throw payTypes.error
          return {
            rows: [
              ...windowRows.filter((row) => registerRowReadByRun(row, readerRunIds, true)),
              ...lateRows.filter((row) => row.input_date < deviation.start || row.input_date > deviation.end),
            ],
            payTypes: payTypes.payTypes,
          }
        }),
    // Absence before the window that no run reads, named in a warning (11).
    // Given lines carry the absence money themselves, and a correction keeps
    // the window of the run it corrects.
    loadUnreadAbsence(supabase, {
      companyId,
      runId: id,
      employees:
        payLinesAsGiven || (run as { corrects_run_id?: string | null }).corrects_run_id
          ? []
          : roster.map((sre) => ({
              id: sre.employee.id as string,
              salaryType: sre.employee.salary_type,
              workdaysPerWeek: sre.employee.workdays_per_week > 0 ? sre.employee.workdays_per_week : 5,
            })),
      windowStart: deviation.start,
      calendarLeave: calculationPolicy.long_leave === 'calendar_after_five_workdays',
    }),
  ])
  if (absenceLoad.status === 'rejected') throw absenceLoad.reason
  if (workedLoad.status === 'rejected') return databaseError(workedLoad.reason)
  if (benefitsLoad.status === 'rejected') return databaseError(benefitsLoad.reason)
  if (recurringLoad.status === 'rejected') return databaseError(recurringLoad.reason)
  if (variablePayLoad.status === 'rejected') return databaseError(variablePayLoad.reason)
  if (procentregelnBasisLoad.status === 'rejected') return databaseError(procentregelnBasisLoad.reason)
  if (payInputLoad.status === 'rejected') return databaseError(payInputLoad.reason)
  if (unreadAbsenceLoad.status === 'rejected') return databaseError(unreadAbsenceLoad.reason)
  const payInputsByEmployee = groupByEmployee(payInputLoad.value.rows)
  const payTypeById = new Map(payInputLoad.value.payTypes.map((payType) => [payType.id, payType]))
  const absenceByEmployee = absenceLoad.value
  const workedDaysByEmployee = groupByEmployee(workedLoad.value)

  // Late days carried to this run for an employee no longer on it (removed
  // while a day was being carried): no other run reads them, so the run is
  // refused by name until the employee is back or the days are gone.
  const onRun = new Set(employeeIds)
  const strandedDates = new Map<string, string[]>()
  for (const [employeeId, rows] of absenceByEmployee) {
    if (!onRun.has(employeeId) && rows.lateDays.length > 0) strandedDates.set(employeeId, rows.lateDays.map((d) => d.absence_date))
  }
  for (const [employeeId, rows] of workedDaysByEmployee) {
    if (onRun.has(employeeId)) continue
    const late = rows.filter((d) => d.carried_to_run_id).map((d) => d.work_date)
    if (late.length > 0) strandedDates.set(employeeId, [...(strandedDates.get(employeeId) ?? []), ...late])
  }
  for (const [employeeId, rows] of payInputsByEmployee) {
    if (onRun.has(employeeId)) continue
    const late = rows.filter((row) => row.carried_to_run_id).map((row) => row.input_date)
    if (late.length > 0) strandedDates.set(employeeId, [...(strandedDates.get(employeeId) ?? []), ...late])
  }
  if (strandedDates.size > 0) {
    // read-error-ignored: the run is refused either way; the names only label the refusal, which falls back to the employee id
    const { data: names } = await supabase
      .from('employees')
      .select('id, first_name, last_name')
      .eq('company_id', companyId)
      .in('id', Array.from(strandedDates.keys()))
    const nameOf = new Map(
      ((names ?? []) as Array<{ id: string; first_name: string | null; last_name: string | null }>).map((e) => [
        e.id,
        `${e.first_name ?? ''} ${e.last_name ?? ''}`.trim(),
      ]),
    )
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: {
        reason: 'late_days_without_payslip',
        issues: Array.from(strandedDates.entries()).map(
          ([employeeId, dates]) =>
            `${nameOf.get(employeeId) || employeeId}: dagar från en tidigare period (${describeLateDates(dates)}) är knutna till lönekörningen, ` +
            'men den anställda finns inte på den. Lägg till den anställda igen, eller ta bort dagarna.',
        ),
      },
    }
  }
  // Only the roster's hourly and premium employees price worked days. Given
  // lines price none: the late ones say which days their hours are for (8f).
  for (const employeeId of Array.from(workedDaysByEmployee.keys())) {
    if (!payLinesAsGiven && !workedDayEmployeeIds.includes(employeeId)) workedDaysByEmployee.delete(employeeId)
  }
  const benefitsByEmployee = groupByEmployee(benefitsLoad.value)
  const recurringByEmployee = groupByEmployee(recurringLoad.value)
  const variablePayRunsByEmployee = variablePayLoad.value
  const procentregelnBasisByEmployee = procentregelnBasisLoad.value

  // 7d. Vacation days in the payroll calendar, counted per employee
  //     (lib/salary/register-vacation-days.ts). Given lines carry the
  //     vacation themselves. Nobody with vacation or a late day in the
  //     calendar, no read.
  const calendarVacationByEmployee = new Map<string, RegisterVacationDays>()
  // The paid days left before this run, for employees whose calendar
  // vacation draws on them.
  const paidDaysLeftByEmployee = new Map<string, OpenBalanceDays | null>()
  if (!payLinesAsGiven) {
    try {
      const weekRows = await loadVacationWeekRows(supabase, {
        companyId,
        employees: roster.map((sre) => ({ id: sre.employee.id as string, workdaysPerWeek: sre.employee.workdays_per_week })),
        absence: absenceByEmployee,
      })
      for (const { employee } of roster) {
        const rows = absenceByEmployee.get(employee.id)
        if (!rows || ![...rows.periodDays, ...(weekRows.get(employee.id) ?? [])].some((d) => d.absence_type === 'vacation')) continue
        calendarVacationByEmployee.set(
          employee.id,
          registerVacationDays({
            periodDays: rows.periodDays,
            lateDays: rows.lateDays,
            weekRows: weekRows.get(employee.id),
            workdaysPerWeek: employee.workdays_per_week,
            employmentStart: employee.employment_start,
            employmentEnd: employee.employment_end,
          }),
        )
      }
      const withCalendarVacation = roster
        .map((sre) => sre.employee)
        .filter((employee) => {
          const days = calendarVacationByEmployee.get(employee.id)
          return days?.ok === true && days.daysOff > 0
        })
      // Procentregeln prices the days from last year's payslips, read above
      // only for employees with a vacation line.
      const calendarBasisEmployeeIds = withCalendarVacation
        .filter((employee) => employee.vacation_rule === 'procentregeln' && !procentregelnBasisEmployeeIds.includes(employee.id))
        .map((employee) => employee.id as string)
      if (calendarBasisEmployeeIds.length > 0) {
        const loaded = await loadProcentregelnBasisPayslips(supabase, {
          companyId,
          employeeIds: calendarBasisEmployeeIds,
          from: previousVacationYearStart(currentVacationYearStart),
          to: currentVacationYearStart,
          excludeRunId: id,
        })
        for (const [employeeId, payslips] of loaded) procentregelnBasisByEmployee.set(employeeId, payslips)
      }
      // The vacation ledger puts a run's leave in the year its window ends in.
      const drawing = withCalendarVacation.filter((employee) => hasPaidVacationDays(employee.vacation_rule))
      const ledger = await deriveOpenVacationLedgerRows(
        supabase,
        companyId,
        drawing.map((employee) => employee.id as string),
        { asOf: deviation.end },
      )
      if (!ledger.ok) throw new Error(`Failed to load vacation balances: ${ledger.message}`)
      const leaveYearStart = getVacationYearStart(deviation.end, vacationYearBasis)
      for (const employee of drawing) {
        paidDaysLeftByEmployee.set(employee.id, paidDaysLeftBefore(ledger.rows, employee, leaveYearStart))
      }
    } catch (err) {
      return databaseError(err)
    }
  }

  // Per-run aggregates collected during the loop.
  let totalGross = 0
  let totalTax = 0
  let totalNet = 0
  let totalAvgifter = 0
  let totalVacationAccrual = 0
  let totalEmployerCost = 0

  // Surfaced as warnings: UI / agent shows alongside the successful
  // calculation, not an error.
  const lakarintygEmployees: string[] = []
  // Employees with late days (lib/salary/late-days.ts): priced with this run's pay.
  const lateDayEmployees: string[] = []
  const premiumDaysToCheck: PremiumDaysToCheck[] = []
  // On a correction: late absence next to a hand-typed deduction copied from
  // the paid run, which would deduct the same days twice.
  const handLinesBesideLateDays: string[] = []
  const fkReportingEmployees: string[] = []
  const hourlyKarensEmployees: string[] = []
  // Hourly totals entered on the run row that the calculation pays or
  // replaces by rule (8b2, entered-hours-warnings.ts), told from the sums the
  // last calculation stored from the calendar, and those sums it clears
  // because their days are gone; what this one stores, for the next (step 10).
  const enteredHoursWithoutDeviations: EnteredHoursPaidWithoutDeviations[] = []
  const enteredHoursReplaced: EnteredHoursReplacedByCalendar[] = []
  const calendarHoursGone: CalendarHoursGone[] = []
  const storedFromCalendar = hoursFromCalendarOf(run.calculation_params)
  const hoursFromCalendar: Record<string, number> = {}
  let pricesHourlyPay = false
  // Given runs: förmåner and standing rows registered on the employee that
  // the sent lines hold no row of the same type for.
  const unsentRegisteredLines: string[] = []
  // Given runs: sent sick, VAB or parental rows with no registered day of the
  // kind in the period. The AGI frånvarouppgifter, the 120-day split and
  // hourly pay's semesterlönegrundande hours read the register, not the rows.
  const unregisteredSentAbsence: string[] = []
  const doubleBenefitAdjustments: string[] = []
  const lastYearsCarBenefits: string[] = []
  const vaxaStodRefundEmployees: string[] = []
  const variableVacationPayEmployees: string[] = []
  const vacationDaysPayEmployees: string[] = []
  // What the calendar cannot settle about vacation (8e0).
  const calendarVacationNotes = emptyCalendarVacationNotes()
  const netRepayments: string[] = []
  // Employees paid idrottsersättning whose pay for the year reaches the limit.
  const sportsLimitReached: string[] = []
  const sportsEarlierUnpaid: string[] = []
  // Employees a correction counts with another F-skatt answer than the month it corrects.
  const fSkattDroppedByCorrection: string[] = []
  // Benefits and standing rows the corrected payslip had that the register no longer gives its month.
  const standingRowsDroppedByCorrection: string[] = []
  const fSkattAddedByCorrection: string[] = []
  const sportsDroppedByCorrection: string[] = []
  const sportsAddedByCorrection: string[] = []
  // Employees whose A1 certificate does not cover the days the pay is for,
  // each with the certificate's dates.
  const certificateExpired: string[] = []
  const certificatePartly: string[] = []
  const foreignInsuranceDroppedByCorrection: string[] = []
  const foreignInsuranceAddedByCorrection: string[] = []
  // Employees whose personnummer could not be decrypted: their avgift rate,
  // which follows the age, is unknown, so their rows stay uncalculated.
  const unreadablePersonnummerEmployees: string[] = []
  // Vacation days the law and the data cannot price (vacation-days-pay.ts):
  // collected for the whole roster, then refused together before anything
  // is written.
  const vacationPayIssues: Array<{ employee: string; message: string; message_en: string }> = []
  // Given lines that deduct an hourly employee's absence (8a), refused together (8z).
  const givenHourlyDeductionIssues: string[] = []
  // Absence that cannot be priced (8a), refused together (8z).
  const absenceInputIssues: string[] = []
  // Rows of semesterlön for rörliga lönedelar paid with the salary that the
  // calculation cannot accept (variable-vacation-pay.ts paidWithSalaryIssue).
  const variableVacationPayWithSalaryIssues: Array<{ employee: string; message: string; message_en: string }> = []

  // What the loop decides to write. Nothing is written until every employee
  // is priced (step 9), so a refusal part-way leaves the run as it was.
  const staleSalaryTypeRows: typeof roster = []
  const hourlyLineRefreshIds: string[] = []
  const monthlyLineAmounts: Array<{ salaryRunEmployeeId: string; amount: number }> = []
  const derivedLineRows: Array<Record<string, unknown>> = []
  const lineFlagFixes: Array<{ id: string; itemType: SalaryLineItemType }> = []
  // readAt: the row's updated_at as step 0 read it, which the write holds to (9e).
  const rosterWrites: Array<{ id: string; readAt: string; columns: Record<string, unknown> }> = []

  // 8. Per-employee calculation: in memory, no reads and no writes.
  for (const sre of roster) {
    const emp = sre.employee

    // 8-. The engine prices the employee's live pay type (on a correction
    //     the payslip's own, step 3). A row whose salary_type snapshot
    //     predates a switch between hourly and monthly pay gets its
    //     Grundlön/Timlön display line brought in line first
    //     (lib/salary/base-salary-line.ts, step 9a) and the snapshot with the
    //     row (8g, 9e); the branches below price the new line.
    const staleSalaryType = Boolean(sre.salary_type && emp.salary_type && sre.salary_type !== emp.salary_type)
    // Given lines are never swapped: the snapshot alone follows the pay type (8g).
    const swapsBaseLine = staleSalaryType && !payLinesAsGiven
    if (swapsBaseLine) staleSalaryTypeRows.push(sre)
    // The run's monthly salary under the live pay type. A row whose pay type
    // is stale never had one of its own (lib/salary/base-salary-line.ts), so
    // it is priced from the employee's, the figure 9e writes back.
    const runMonthlySalary: number = staleSalaryType ? runMonthlySalaryFor(emp) : sre.monthly_salary

    // 8a. Derive absence line items from per-day records. The cutover karens
    //     adjustment applies only while the 12-month högriskskydd lookback
    //     still reaches into pre-cutover time; past that horizon the
    //     adjustment is stale and imported day rows carry the truth.
    const opening = openingByEmployee.get(emp.id)
    const lookbackStartMs = Date.parse(`${deviation.start}T00:00:00Z`) - 365 * 86_400_000
    const karensAdjustmentApplies =
      opening !== undefined &&
      opening.karensPeriodsAdjustment > 0 &&
      lookbackStartMs < Date.parse(`${opening.cutoverDate}T00:00:00Z`)
    const hourlyPay = emp.salary_type === 'hourly'
    let absenceResult: ReturnType<typeof deriveEmployeeAbsence>
    try {
      absenceResult = deriveEmployeeAbsence({
        rows: absenceByEmployee.get(emp.id),
        // The pay the deductions are taken from. sre.monthly_salary is the
        // full-time salary; a 10 % employee's karensavdrag comes off 10 % of it,
        // the same base the engine's Step 1 pays (issue #2879). Hourly pay has
        // no such salary (a stale monthly_salary from before a switch to hourly
        // must never be deducted from timlön): sick pay is priced from the
        // timlön and the hours on the sick rows instead.
        monthlySalary: hourlyPay ? 0 : degreeAdjustedMonthlySalary(runMonthlySalary, emp.employment_degree),
        salaryType: hourlyPay ? 'hourly' : 'monthly',
        hourlyRate: hourlyPay ? emp.hourly_rate : null,
        // Given lines carry the absence money: the register is read for the
        // counts, the notices, the semesterlönegrundande hours and the split
        // at the 120-day cap, never priced.
        amountsUnused: payLinesAsGiven,
        payrollConfig: config,
        periodStart: deviation.start,
        periodEnd: deviation.end,
        karensPeriodsAdjustment: karensAdjustmentApplies ? opening.karensPeriodsAdjustment : 0,
        dailyDivisor: dailyDivisor(emp.workdays_per_week),
        // Scheduled hours per day weight partial absence rows (4 h of an 8 h day
        // is half a day). hours_per_week already reflects the employment degree.
        hoursPerDay: scheduledHoursPerDay(emp.hours_per_week, emp.workdays_per_week),
        hoursPerWeek: emp.hours_per_week > 0 ? emp.hours_per_week : 40,
        workdaysPerWeek: emp.workdays_per_week > 0 ? emp.workdays_per_week : 5,
        calculationPolicy,
      })
    } catch (err) {
      // An input the absence cannot be priced without: refused by name (8z)
      // rather than paid as 0 kr.
      if (!(err instanceof AbsenceInputError)) throw err
      absenceInputIssues.push(`${emp.first_name} ${emp.last_name}: ${err.message}`)
      continue
    }
    // Hourly pay's semesterlönegrundande absence is valued at the timlön
    // (Semesterlagen 16 b §, the engine's absence vacation basis) under
    // procentregeln. Given lines carry the pay itself, so only then is a
    // missing timlön a refusal, by name, rather than a base silently short.
    if (
      payLinesAsGiven &&
      hourlyPay &&
      emp.vacation_rule === 'procentregeln' &&
      absenceResult.qualifyingAbsenceHours > 0 &&
      !(Number(emp.hourly_rate) > 0)
    ) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        details: {
          issues: [`${emp.first_name} ${emp.last_name}: ${GIVEN_ABSENCE_HOURLY_RATE_MISSING_MESSAGE}`],
          reason: 'absence_input_incomplete',
        },
      }
    }
    // Given lines for hourly pay carry the hours worked only, and under
    // procentregeln the registered semesterlönegrundande absence hours are
    // added to the base at the timlön. Any deduction for sick, VAB or
    // parental leave, or a karensavdrag larger than the sjuklön it is taken
    // from, means the absent hours were paid as Timlön and stay in the base.
    // Collected, refused below (8z).
    if (payLinesAsGiven && hourlyPay && emp.vacation_rule === 'procentregeln') {
      const refused = givenHourlyAbsenceDeductionRows((sre.line_items || []) as Array<{ item_type: string; amount: number; description?: string | null }>)
      if (refused.length > 0) {
        givenHourlyDeductionIssues.push(`${emp.first_name} ${emp.last_name}: ${refused.join(', ')}`)
        continue
      }
    }

    // 8b. For hourly employees, derive worked hours from the calendar.
    //     For all employees (when premium rules exist), the same rows feed
    //     the shift-premium engine in 8z below.
    let derivedHoursWorked: number | null = null
    // The total set on the run row. hours_worked can instead hold the
    // calendar's sum an earlier calculation stored there (8g), which is no
    // total: once none of its days is left in the window it pays nothing,
    // and 8g clears it (entered-hours-warnings.ts).
    const storedCalendarSum = holdsCalendarSum(sre, storedFromCalendar)
    const enteredHours = storedCalendarSum ? 0 : Number(sre.hours_worked) || 0
    let calendarSumGone = false
    // The hours step 8f prices: the period's own (calendar, or the total set
    // on the run row) and the late hours carried to the run.
    let pricedHours = 0
    let workedDayRows: WorkedDayRow[] = []
    const employeeWorkedDays = workedDaysByEmployee.get(emp.id) ?? []
    if (emp.salary_type === 'hourly' || premiumRules.length > 0) {
      workedDayRows = employeeWorkedDays
    }
    // Rows derived for this employee, in the order they are inserted.
    const hourlyLineRows: Array<Record<string, unknown>> = []
    if (emp.salary_type === 'hourly' && !payLinesAsGiven) {
      // Late hours (lib/salary/late-days.ts) are paid on top of the period's
      // own: they never replace the total set on the run row, and they are
      // not the period's hours, so the hours_worked snapshot leaves them out.
      const ownDays = employeeWorkedDays.filter((d) => !d.carried_to_run_id)
      const lateDays = employeeWorkedDays.filter((d) => d.carried_to_run_id)
      derivedHoursWorked = ownDays.reduce((sum, d) => roundOre(sum + Number(d.hours)), 0)
      calendarSumGone = storedCalendarSum && derivedHoursWorked === 0
      const lateHours = lateDays.reduce((sum, d) => roundOre(sum + Number(d.hours)), 0)
      opLog.info('Derived hours_worked from calendar', {
        employeeId: emp.id,
        periodStart: deviation.start,
        periodEnd: deviation.end,
        rowCount: ownDays.length,
        derivedHoursWorked,
        lateRowCount: lateDays.length,
        lateHours,
      })

      // Refresh the hourly_salary line item so the displayed Lönerader table
      // matches what the engine actually calculated: the calendar's hours,
      // or without calendar days the period's total set on the run row
      // (accounted#1), plus the late hours, the same hours step 8f prices.
      // One Timlön line with the total either way.
      // The rate and an account chosen on the line stay on it: the payslip
      // prints the à-pris, and the booking posts the line on its account.
      // A calendar's sum that 8g clears leaves the line showing hours no
      // longer paid: it is refreshed too, to no hours.
      pricedHours = roundOre((derivedHoursWorked > 0 ? derivedHoursWorked : enteredHours) + lateHours)
      if ((pricedHours > 0 || calendarSumGone) && (emp.hourly_rate || 0) > 0) {
        const baseAmount =
          multiplyOre(emp.hourly_rate as number, pricedHours)
        const currentLine = ((sre.line_items || []) as Array<Record<string, unknown>>).find(
          (li) => li.item_type === 'hourly_salary',
        )
        hourlyLineRefreshIds.push(sre.id)
        hourlyLineRows.push({
          salary_run_employee_id: sre.id,
          company_id: companyId,
          item_type: 'hourly_salary',
          description:
            'Timlön' +
            lateDaysSuffix(
              lateDays.map((d) => d.work_date),
              ownDays.length === 0 && !(enteredHours > 0),
            ),
          quantity: pricedHours > 0 ? pricedHours : null,
          unit_price: emp.hourly_rate,
          amount: baseAmount,
          ...payslipLineFlags('hourly_salary'),
          account_number: (currentLine?.account_number as string | null | undefined) ?? null,
          sort_order: 0,
        })
      }
    }

    // Refresh the monthly 'Grundlön' line so the displayed Lönerader table
    // matches the per-run monthly salary the engine actually uses. The engine
    // recomputes baseSalary from sre.monthly_salary (not from this line item),
    // so this update is display-only: it keeps the row consistent after the
    // user edits this month's salary on the draft. monthlyBaseSalary is the
    // engine's own Step 1, so a partial month (and the company's
    // partial_month convention) shows the same figure the calculation used.
    // Written only when a line differs (or was just swapped in by 8-): a
    // recalculation of an unchanged draft rewrites nothing.
    if (emp.salary_type === 'monthly' && !payLinesAsGiven) {
      const baseAmount = monthlyBaseSalary({
        monthlySalary: runMonthlySalary || 0,
        employmentDegree: emp.employment_degree,
        employmentStart: emp.employment_start,
        employmentEnd: emp.employment_end,
        periodStart,
        periodEnd,
        calculationPolicy,
      })
      const lineDiffers = ((sre.line_items || []) as Array<Record<string, unknown>>).some(
        (li) => li.item_type === 'monthly_salary' && li.amount !== baseAmount,
      )
      if (staleSalaryType || lineDiffers) {
        monthlyLineAmounts.push({ salaryRunEmployeeId: sre.id, amount: baseAmount })
      }
    }

    const employeeName = `${emp.first_name} ${emp.last_name}`
    // Given lines price no register day, a late one included.
    if (!payLinesAsGiven && ((absenceByEmployee.get(emp.id)?.lateDays.length ?? 0) > 0 || employeeWorkedDays.some((d) => d.carried_to_run_id))) {
      lateDayEmployees.push(employeeName)
    }
    if (!payLinesAsGiven && (run as { corrects_run_id?: string | null }).corrects_run_id && (absenceByEmployee.get(emp.id)?.lateDays.length ?? 0) > 0) {
      for (const li of (sre.line_items || []) as Array<Record<string, unknown>>) {
        if (isHandDeductionLine(li)) handLinesBesideLateDays.push(`${employeeName} ("${String(li.description ?? '')}")`)
      }
    }
    if (absenceResult.flagLakarintyg) lakarintygEmployees.push(employeeName)
    if (absenceResult.flagFkReporting) fkReportingEmployees.push(employeeName)
    // An hourly employee's karensavdrag rests on the weekly hours registered
    // on the employee (SjLL 6 § 2 st: the average week). Named every time, so
    // a schedule left at the default is seen before the run is approved.
    if (!payLinesAsGiven && hourlyPay && absenceResult.lineItems.some((li) => li.item_type === 'sick_karens')) {
      hourlyKarensEmployees.push(`${employeeName} (${emp.hours_per_week > 0 ? emp.hours_per_week : 40} tim/vecka)`)
    }

    // 8b2. Hours entered as one total on the run row (8b prices them only
    //      without calendar days). Never refused: the calculation cannot
    //      tell hours paid twice from hours paid late on purpose, so it says
    //      what it did. A run that reads no deviations still pays the total,
    //      which the run that reads the days can pay again. Calendar days
    //      win over a total that differs, and 8g stores their sum in its
    //      place: named unless the stored figure is that sum from the last
    //      calculation (a day corrected in the calendar since). That sum
    //      with none of its days left in the window is no total: unpaid and
    //      cleared by 8g. Named when the run then pays no hours at all: late
    //      days carried to it can be the same hours on their real dates.
    if (derivedHoursWorked !== null) pricesHourlyPay = true
    if (calendarSumGone && pricedHours === 0) {
      calendarHoursGone.push({ employee: employeeName, hours: roundOre(Number(sre.hours_worked)) })
    }
    const calendarSum = calendarSumToRecord(sre, derivedHoursWorked, storedFromCalendar)
    if (calendarSum !== undefined) hoursFromCalendar[sre.id] = calendarSum
    if (derivedHoursWorked !== null && enteredHours > 0) {
      if (isEmptyDeviationWindow(deviation)) {
        enteredHoursWithoutDeviations.push({ employee: employeeName, hours: enteredHours })
      } else if (
        derivedHoursWorked > 0 &&
        roundOre(enteredHours) !== derivedHoursWorked &&
        isEnteredTotal(sre, storedFromCalendar)
      ) {
        enteredHoursReplaced.push({ employee: employeeName, enteredHours, calendarHours: derivedHoursWorked })
      }
    }

    // 8d. Derive benefit line items from employee_benefits. Given lines
    //     carry the förmåner and the standing rows (8d3) themselves.
    const registeredBenefits = benefitsOnPayday(
      (benefitsByEmployee.get(emp.id) ?? []).filter((b) => b.monthly_value > 0),
      run.payment_date,
    )
    const standingBenefits = payLinesAsGiven ? [] : registeredBenefits
    lastYearsCarBenefits.push(
      ...standingBenefits
        .filter((b) => isLastYearsCarBenefit(b, run.payment_date))
        .map((b) => `${employeeName} ("${b.description}")`),
    )
    const derivedBenefitRows = standingBenefits
      .map((b, idx) => {
        const itemType = BENEFIT_TYPE_TO_LINE_ITEM[b.benefit_type] ?? 'benefit_other'
        return {
          salary_run_employee_id: sre.id,
          company_id: companyId,
          item_type: itemType,
          description: b.description,
          quantity: 1,
          amount: roundOre(b.monthly_value),
          ...payslipLineFlags(itemType),
          account_number: null,
          sort_order: 200 + idx,
          source_benefit_id: b.id,
        }
      })

    // 8d3. Derive recurring line items from employee_recurring_lines: same
    //      lifecycle as the benefit rows (deleted by back-link, re-derived for
    //      rows whose validity window covers the payment date). A recurring text row is copied as words only (no
    //      quantity, amount 0, no account) and sorts directly under the base
    //      salary row; it is stored on the run, so the payslip keeps the text
    //      it was issued with even if the recurring line changes later.
    const activeRecurring = (recurringByEmployee.get(emp.id) ?? []).filter(
      (r) => !r.valid_to || r.valid_to >= run.payment_date,
    )
    if (payLinesAsGiven) {
      const sentTypes = new Set(((sre.line_items || []) as Array<{ item_type?: unknown }>).map((li) => li.item_type))
      const unsent = [
        ...registeredBenefits
          .filter((b) => !sentTypes.has(BENEFIT_TYPE_TO_LINE_ITEM[b.benefit_type] ?? 'benefit_other'))
          .map((b) => b.description),
        // A text row carries words only: nothing is missing without it.
        ...activeRecurring.filter((r) => r.item_type !== 'text' && !sentTypes.has(r.item_type)).map((r) => r.description),
      ]
      if (unsent.length > 0) unsentRegisteredLines.push(`${employeeName} (${unsent.map((d) => `"${d}"`).join(', ')})`)
      const registered = new Set<string>((absenceByEmployee.get(emp.id)?.periodDays ?? []).map((d) => d.absence_type))
      const unregistered = [...REGISTER_READ_ABSENCE_LABELS].filter(
        ([absenceType]) =>
          !registered.has(absenceType) &&
          [...sentTypes].some((t) => DERIVED_LINE_ABSENCE_TYPE[t as DerivedLineItem['item_type']] === absenceType),
      )
      if (unregistered.length > 0) {
        unregisteredSentAbsence.push(`${employeeName} (${unregistered.map(([, label]) => label).join(', ')})`)
      }
    }
    let textIdx = 0
    const derivedRecurringRows = (payLinesAsGiven ? [] : activeRecurring).map((r, idx) => {
      const itemType = r.item_type as SalaryLineItemType
      const text = itemType === 'text'
      return {
        salary_run_employee_id: sre.id,
        company_id: companyId,
        item_type: itemType,
        description: r.description,
        quantity: text ? null : 1,
        amount: text ? 0 : roundOre(r.amount),
        ...payslipLineFlags(itemType),
        // A text row has no account; any other row carries its own
        // override, else the default resolved at booking (account-mapping.ts
        // lineItemAccount).
        account_number: text ? null : r.account_number || null,
        // The benefit a payment line pays for travels with the payslip row:
        // the engine, the AGI and the booking read it there. Only written
        // when set, so the insert names no new column for any other row.
        ...(r.benefit_type ? { benefit_type: r.benefit_type } : {}),
        sort_order: text ? RECURRING_TEXT_SORT_ORDER + textIdx++ : 250 + idx,
        source_recurring_line_id: r.id,
      }
    })
    const derivedFrom = new Set<string>([
      ...derivedBenefitRows.map((row) => row.source_benefit_id),
      ...derivedRecurringRows.map((row) => row.source_recurring_line_id),
    ])
    const standingRowsGone = payLinesAsGiven
      ? []
      : (correctedPayslips.get(emp.id)?.standingRows ?? []).filter((row) => !derivedFrom.has(row.sourceId))
    if (standingRowsGone.length > 0) {
      standingRowsDroppedByCorrection.push(`${employeeName} (${standingRowsGone.map((row) => `"${row.description}"`).join(', ')})`)
    }

    // 8d4. Pay inputs (lib/salary/pay-inputs.ts): one row per input the run
    //      reads, through its pay type, priced by the rule the writer
    //      checked: its amount, else quantity x its price or the pay type's.
    //      Same lifecycle as the recurring rows (deleted by back-link,
    //      derived again), so a changed input or pay type shows at the next
    //      calculation. An input from an earlier period carried here names
    //      its date. One the rule no longer prices (its pay type was changed
    //      since, or it is Timlön and the employee is now paid by the hour,
    //      whose Timlön the engine reads as Step 1's display, never as pay)
    //      refuses the calculation by name. Nothing is written yet.
    // The dates this payslip's pay is for, where the pay has one: what an A1
    // certificate has to cover besides the payslip's own days (8f).
    const paidDates: string[] = []
    let variablePayEarnedOn: VariablePayRun[] = []
    const derivedPayInputRows: Array<Record<string, unknown> & { item_type: SalaryLineItemType; amount: number; description: string } & PayslipLineFlags> = []
    for (const [idx, input] of (payInputsByEmployee.get(emp.id) ?? []).entries()) {
      const payType = payTypeById.get(input.pay_type_id)
      const priced = payType
        ? pricePayInput(
            { quantity: numberOrNull(input.quantity), unit_price: numberOrNull(input.unit_price), amount: numberOrNull(input.amount) },
            payType,
            emp.salary_type,
          )
        : null
      if (!payType || !priced || !priced.ok) {
        return {
          ok: false,
          code: 'PAY_INPUT_NOT_PRICEABLE',
          details: {
            employee_id: emp.id,
            employee_name: employeeName,
            salary_pay_input_id: input.id,
            date: input.input_date,
            reason: priced && !priced.ok ? priced.reason : 'pay_type_unknown',
            message: priced && !priced.ok ? priced.message : 'Lönearten raden pekar på finns inte längre.',
          },
        }
      }
      const text = input.description ?? payType.name
      const late = input.input_date < deviation.start || input.input_date > deviation.end
      if (priced.amount > 0 && payslipLineFlags(priced.itemType).is_avgift_basis) paidDates.push(input.input_date)
      derivedPayInputRows.push({
        salary_run_employee_id: sre.id,
        company_id: companyId,
        item_type: priced.itemType,
        description: late ? `${text} (${input.input_date})` : text,
        quantity: priced.quantity,
        unit_price: priced.unitPrice,
        amount: priced.amount,
        ...payslipLineFlags(priced.itemType),
        account_number: payType.account_number,
        dimensions: input.dimensions ?? {},
        pay_type_id: payType.id,
        sort_order: 150 + idx,
        source_pay_input_id: input.id,
      })
    }

    // 8c. Derived absence rows. Each line names the dates it is for, and which
    //     of them are late days, so the payslip shows which days were counted
    //     and why an earlier month's absence is deducted here
    //     (lib/salary/late-days.ts).
    const employeeAbsence = absenceByEmployee.get(emp.id)
    const absenceRows = (payLinesAsGiven ? [] : absenceResult.lineItems).map(({ dates, ...li }, idx) => ({
      salary_run_employee_id: sre.id,
      company_id: companyId,
      ...li,
      description:
        li.description +
        lineDatesSuffix(
          dates,
          (employeeAbsence?.lateDays ?? [])
            .filter((d) => d.absence_type === DERIVED_LINE_ABSENCE_TYPE[li.item_type])
            .map((d) => d.absence_date),
        ),
      amount: roundOre(li.amount),
      account_number: null,
      sort_order: 100 + idx,
    }))

    // 8d2. Derive shift-premium rows (OB-tillägg, övertid 50/100). The engine
    //      reads each day's shifts, pays no premium for more than the day's
    //      hours, and takes a day without times for 08:00-17:00. The days
    //      whose premium rests on a guess are named in a warning (11). Each rule is
    //      priced in its own form from the employee's pay basis (premiumPayBasis:
    //      the hourly wage, and for monthly-paid staff the full-time and the
    //      actual månadslön of this run). Every row carries the rule that won
    //      its minutes and the rule as used (source_premium_rule_id,
    //      premium_basis), so the line can be explained after the rule
    //      changes and a correction run recomputes from the dated rules.
    let derivedPremiumRows: Array<PayslipLineFlags & {
      salary_run_employee_id: string
      company_id: string
      item_type: ShiftPremiumItemType
      description: string
      quantity: number
      amount: number
      account_number: string | null
      sort_order: number
      source_premium_rule_id: string
      premium_basis: Record<string, unknown>
    }> = []

    if (premiumRules.length > 0 && workedDayRows.length > 0) {
      const pay = premiumPayBasis({
        salary_type: emp.salary_type,
        hourly_rate: emp.hourly_rate,
        monthly_salary: runMonthlySalary,
        employment_degree: emp.employment_degree,
        hours_per_week: emp.hours_per_week,
      })
      const shifts: WorkedDayShift[] = workedDayRows.map((row) => ({
        work_date: row.work_date,
        hours: Number(row.hours),
        start_time: row.start_time,
        end_time: row.end_time,
        shifts: row.shifts,
      }))
      const premiumsFor = (workedDays: WorkedDayShift[]) =>
        computePremiums({
          employeeId: emp.id,
          baseHourlyRate: pay.hourlyRate,
          monthlySalary: pay.monthlySalary,
          workedDays,
          rules: premiumRules,
        })
      const premiums = premiumsFor(shifts)
      if (emp.foreign_social_insurance_from) {
        paidDates.push(...shifts.filter((shift) => premiumsFor([shift]).lines.some((l) => l.amount > 0)).map((shift) => shift.work_date))
      }
      if (premiums.daysToCheck.length > 0) premiumDaysToCheck.push({ employee: employeeName, days: premiums.daysToCheck })
      derivedPremiumRows = premiums.lines.map((line, idx) => ({
        salary_run_employee_id: sre.id,
        company_id: companyId,
        item_type: line.itemType,
        description: line.description,
        quantity: line.hours,
        amount: line.amount,
        ...payslipLineFlags(line.itemType),
        account_number: null,
        sort_order: 300 + idx,
        source_premium_rule_id: line.sourceRuleId,
        premium_basis: line.basis as unknown as Record<string, unknown>,
      }))
    }

    // 8e. Assemble the in-memory line item set fed to calculateSalary.
    const manualRows = ((sre.line_items || []) as Array<Record<string, unknown>>)
      // Everything the calculation derives is re-derived above; the rest are
      // manual lines (only the engine's own semesterersättning row counts as
      // derived: a manually entered one is a wage the operator decided on).
      // The line commands refuse hand edits to exactly these rows. A text row
      // is words only and never reaches the engine. Nor does the Grundlön/
      // Timlön row that shows Step 1: of the live pay type, or of the
      // snapshot's while 9a has yet to swap it (it deletes that row). A
      // base-salary row of another type is pay on top (crm#1331).
      .filter((li) => !isCalculatedLine(li, { externalPayLines: payLinesAsGiven }) && !isTextRow(li))
      // Given lines: the Grundlön/Timlön rows are Step 1 itself (the engine's
      // payLinesAsGiven), so they go to the engine.
      .filter((li) => payLinesAsGiven || !isBaseSalaryDisplayLine(li.item_type, [emp.salary_type, sre.salary_type]))
    // The type's flags, not the stored ones: a row written before the line
    // commands derived them keeps its type's meaning, and is stored right
    // again (step 9b) for the booking and the reports that read the row.
    const manualFlaggedRows = manualRows.map((li) => {
      const flags = payslipLineFlags(li.item_type as SalaryLineItemType)
      if ((Object.keys(flags) as Array<keyof PayslipLineFlags>).some((flag) => li[flag] !== flags[flag])) {
        lineFlagFixes.push({ id: li.id as string, itemType: li.item_type as SalaryLineItemType })
      }
      return {
        ...flags,
        item_type: li.item_type as string,
        amount: li.amount as number,
        one_off_tax_percent: li.one_off_tax_percent as number | null | undefined,
        benefit_type: li.benefit_type as string | null | undefined,
        settles_variable_vacation_pay: li.settles_variable_vacation_pay === true,
      }
    })
    // Given lines: the share of a sent VAB or föräldraledighet deduction past
    // the 120-day cap leaves the semesterunderlag, as the register's own split
    // says (external-pay-lines.ts). The stored row is the one that was sent.
    const manualLineItems = (
      payLinesAsGiven ? splitGivenLeaveAtVacationCap(manualFlaggedRows, absenceResult.lineItems) : manualFlaggedRows
    ).map(engineLine)
    const lineItems = [
      ...manualLineItems,
      ...[
        ...(payLinesAsGiven ? [] : absenceResult.lineItems),
        ...derivedBenefitRows,
        ...derivedPremiumRows,
        ...derivedRecurringRows.filter((row) => !isTextRow(row)),
        ...derivedPayInputRows,
      ].map(engineLine),
    ]

    // 8e0. Pay for the vacation days taken (issue #85, Semesterlagen 16 a,
    //      16 b, 8 and 22 §§; lib/salary/vacation-days-pay.ts): every vacation
    //      line without an amount is priced from the employee's rule, a line
    //      with an amount is paid as entered. The rows carry the engine's
    //      provenance and are replaced on every calculation (step 9c). A
    //      payslip whose days cannot be priced is refused by name below.
    //      Vacation in the payroll calendar (7d) is priced the same way, on a
    //      days line the calculation writes. Where the vacation pay is already
    //      paid with every salary (semesterersättning) the leave is unpaid.
    const calendarVacation = calendarVacationByEmployee.get(emp.id)
    if (calendarVacation && !calendarVacation.ok) {
      vacationPayIssues.push({
        employee: employeeName,
        message: calendarVacation.reason.sv,
        message_en: calendarVacation.reason.en,
      })
      continue
    }
    const calendarDaysOff = calendarVacation?.daysOff ?? 0
    const calendarVacationCategory = emp.vacation_rule === 'semesterersattning' ? 'unpaid' : null
    const enteredVacationLines = ((sre.line_items || []) as Array<Record<string, unknown>>).filter(
      (li) => li.item_type === 'vacation' && !isCalculatedLine(li, { externalPayLines: payLinesAsGiven }),
    )
    const vacationDays = vacationDaysOff([
      ...enteredVacationLines,
      ...(calendarDaysOff > 0
        ? [{ item_type: 'vacation', quantity: calendarDaysOff, vacation_category: calendarVacationCategory }]
        : []),
    ])
    if (calendarVacation) noteCountedVacation(calendarVacationNotes, employeeName, calendarVacation)
    if (calendarDaysOff > 0 && enteredVacationLines.some((li) => Number(li.quantity) > 0)) {
      calendarVacationNotes.countedTwice.push(employeeName)
    }
    if (calendarDaysOff > 0 && calendarVacationCategory === null) {
      noteOverdrawn(calendarVacationNotes, employeeName, {
        paidDaysOff: paidPoolDaysOff(calendarDaysOff, enteredVacationLines),
        paidDaysPerDayOff: paidDaysPerDayOff(emp.vacation_days_per_year, emp.workdays_per_week),
        left: paidDaysLeftByEmployee.get(emp.id) ?? null,
      })
    }
    if (
      payLinesAsGiven &&
      enteredVacationLines.length === 0 &&
      absenceByEmployee.get(emp.id)?.periodDays.some((d) => d.absence_type === 'vacation')
    ) {
      calendarVacationNotes.unsent.push(employeeName)
    }
    const vacationPayRows: Array<Record<string, unknown>> = []
    if (calendarVacation && calendarDaysOff > 0) {
      vacationPayRows.push({
        salary_run_employee_id: sre.id,
        company_id: companyId,
        item_type: 'vacation',
        calculation_source: VACATION_PAY_SOURCE,
        description:
          `Semester ${describeLateDates(calendarVacation.dates)}` +
          (calendarVacationCategory === 'unpaid' ? ', semesterlönen betalas som semesterersättning' : '') +
          lateDaysSuffix(calendarVacation.lateDates, calendarVacation.lateDates.length === calendarVacation.dates.length),
        // The days off: the vacation ledger and vacation_days_taken count them.
        quantity: calendarDaysOff,
        amount: 0,
        vacation_category: calendarVacationCategory,
        ...payslipLineFlags('vacation'),
        account_number: null,
        sort_order: 49,
      })
    }
    let vacationPaySteps: CalculationStep[] = []
    // Vacation pay for days off entered as a number, not as dates.
    let undatedVacationPay = false
    // Given lines carry the vacation pay: a vacation line without an amount
    // records the days for the vacation ledger and pays nothing.
    const hasVacationDays =
      !payLinesAsGiven && (paidLikeDaysOff(vacationDays) > 0 || vacationDays.unpaid > 0 || vacationDays.advance > 0)
    if (hasVacationDays) {
      const vacationPay = deriveVacationDaysPay({
        vacationRule: emp.vacation_rule,
        salaryType: hourlyPay ? 'hourly' : 'monthly',
        // The månadslön at the semestertillfälle: this run's salary at the
        // employment degree, never prorated for a partial month (16 a §).
        monthlySalary: hourlyPay ? 0 : degreeAdjustedMonthlySalary(runMonthlySalary, emp.employment_degree),
        semestertillaggRate: emp.semestertillagg_rate,
        dailyDivisor: dailyDivisor(emp.workdays_per_week),
        paidDaysPerDayOff: paidDaysPerDayOff(emp.vacation_days_per_year, emp.workdays_per_week),
        days: vacationDays,
        procentregelnDayValue:
          emp.vacation_rule === 'procentregeln' && paidLikeDaysOff(vacationDays) > 0
            ? procentregelnDayValue({
                paymentDate: run.payment_date,
                basis: vacationYearBasis,
                employmentStart: emp.employment_start,
                employmentEnd: emp.employment_end ?? null,
                vacationDaysPerYear: emp.vacation_days_per_year,
                vacationPayRate: emp.vacation_pay_rate ?? null,
                payslips: procentregelnBasisByEmployee.get(emp.id) ?? [],
              })
            : undefined,
      })
      if (!vacationPay.ok) {
        // The reason says what to change on the vacation line. Days from the
        // calendar have no line to change, so the way there is said too.
        vacationPayIssues.push({
          employee: employeeName,
          message: vacationPay.reason.sv + (calendarDaysOff > 0 ? CALENDAR_VACATION_HINT_SV : ''),
          message_en: vacationPay.reason.en + (calendarDaysOff > 0 ? CALENDAR_VACATION_HINT_EN : ''),
        })
        continue
      }
      vacationPaySteps = vacationPay.steps
      if (vacationPay.rows.some((row) => row.amount > 0)) {
        paidDates.push(...(calendarVacation?.dates ?? []))
        undatedVacationPay = paidLikeDaysOff(vacationDaysOff(enteredVacationLines)) > 0
      }
      for (const row of vacationPay.rows) {
        // Whether the row replaces salary is the one thing its type cannot say.
        const flags = {
          ...payslipLineFlags('vacation'),
          is_vacation_basis: row.is_vacation_basis,
          is_gross_deduction: row.is_gross_deduction,
        }
        vacationPayRows.push({
          salary_run_employee_id: sre.id,
          company_id: companyId,
          item_type: 'vacation',
          calculation_source: VACATION_PAY_SOURCE,
          description: row.description,
          // No quantity: the days are on the line entered by hand or the one
          // from the calendar, which the vacation ledger and
          // vacation_days_taken count.
          quantity: null,
          amount: row.amount,
          ...flags,
          account_number: null,
          sort_order: row.sort_order,
        })
        lineItems.push(engineLine({ ...flags, item_type: 'vacation', amount: row.amount }))
      }
      if (vacationPay.rows.length > 0) vacationDaysPayEmployees.push(employeeName)
    }

    // 8e0b. Semesterlön for rörliga lönedelar paid with the salary under a
    //       kollektivavtal (variable-vacation-pay.ts): only under
    //       sammalöneregeln, above 0 kr, and no more than this payslip's own
    //       variable pay earns, since a larger payment would be paid again
    //       after the semesterår. Refused by name below.
    //       A given run's own Grundlön or Timlön rows are in lineItems as
    //       Step 1 (calculation-engine.ts), never variable pay.
    const variablePayLines = payLinesAsGiven
      ? lineItems.filter((li) => !isBaseSalaryDisplayLine(li.itemType, [emp.salary_type]))
      : lineItems
    const paidWithSalaryProblem = paidWithSalaryIssue({
      vacationRule: emp.vacation_rule,
      lines: lineItems,
      variablePay: sammaloneVariablePay(variablePayLines),
      rate: resolveVacationPayRate(emp.vacation_days_per_year, emp.vacation_pay_rate),
    })
    if (paidWithSalaryProblem) {
      variableVacationPayWithSalaryIssues.push({
        employee: employeeName,
        ...paidWithSalaryIssueMessage(paidWithSalaryProblem),
      })
      continue
    }

    // 8e1. Semesterlön för rörliga lönedelar (Semesterlagen 16 a § tredje
    //      stycket, 26 § andra stycket, 29 §): under sammalöneregeln the
    //      variable pay that fell due during the semesterår earns the
    //      semesterlön percentage, paid in the first run after the year ends,
    //      or with the final pay when the employment has ended. Derived from
    //      the other payslips every calculation (nothing is stored but the
    //      row), less what an earlier payslip of the year already paid, by
    //      this payout or with the salary under a kollektivavtal. The
    //      row carries the engine's provenance, so the next calculation
    //      replaces it like the semesterersättning row (step 9c).
    const variableVacationPayRows: Array<Record<string, unknown>> = []
    let variableVacationPayStep: CalculationStep | null = null
    //      Also on a given run: the calculation accrues this semesterlön
    //      from the sent lines (Step 9), so it pays it, and the other system
    //      does not send it (external-pay-lines.ts).
    if (emp.vacation_rule === 'sammaloneregeln') {
      const finalSettlement = Boolean(emp.employment_end && emp.employment_end <= periodEnd)
      const variableInput = {
        paymentDate: run.payment_date,
        basis: vacationYearBasis,
        rate: resolveVacationPayRate(emp.vacation_days_per_year, emp.vacation_pay_rate),
        runs: variablePayRunsByEmployee.get(emp.id) ?? [],
        finalSettlement,
        thisRunVariablePay: sammaloneVariablePay(variablePayLines),
        thisRunPaidWithSalary: variableVacationPaidWithSalary(lineItems),
      }
      const variable = payslipVariableVacationPay(variableInput)
      const amount = variable.owed.unpaid
      if (amount > 0) {
        // A final pay settles the running semesterår as well.
        const yearLabel = finalSettlement
          ? `${vacationYearLabel(variable.yearStart, vacationYearBasis)} och ${vacationYearLabel(currentVacationYearStart, vacationYearBasis)}`
          : vacationYearLabel(variable.yearStart, vacationYearBasis)
        const description = `Semesterlön rörliga lönedelar ${yearLabel}`
        variableVacationPayRows.push({
          salary_run_employee_id: sre.id,
          company_id: companyId,
          item_type: 'semesterersattning',
          calculation_source: VACATION_COMPENSATION_SOURCE,
          description,
          quantity: 1,
          amount,
          ...payslipLineFlags('semesterersattning'),
          account_number: null,
          sort_order: 51,
        })
        lineItems.push(engineLine({ ...payslipLineFlags('semesterersattning'), item_type: 'semesterersattning', amount }))
        variablePayEarnedOn = variableVacationPayEarnedOn(variableInput)
        variableVacationPayStep = {
          label: `${description} (Semesterlagen 16 a §)`,
          formula: finalSettlement
            ? 'rörlig lön sedan föregående semesterårs början (slutlön) × semesterlöneprocent − redan utbetalt'
            : 'rörlig lön under föregående semesterår × semesterlöneprocent − redan utbetalt',
          input: {
            variable_pay: variable.owed.variablePay,
            rate: variable.owed.rate,
            payslips: variable.owed.runCount,
            already_paid: variable.owed.alreadyPaid,
          },
          output: amount,
        }
        variableVacationPayEmployees.push(`${emp.first_name} ${emp.last_name}`)
      }
    }

    // 8e2. An employee's payment for a benefit lowers the taxable
    //      förmånsvärde (lib/salary/benefit-payments.ts). Checked on the FINAL
    //      set, not on the stored rows: steps 8d and 8d3 just rebuilt the
    //      benefit and recurring rows from their registers. Refuse by name
    //      rather than let the engine throw a 500 when the payslip cannot say
    //      which benefit the payment is for. Nothing has been written yet.
    const benefitResolution = resolveTaxableBenefits(lineItems)
    if (!benefitResolution.ok) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        details: benefitPaymentRefusalDetails(`${emp.first_name} ${emp.last_name}`, benefitResolution.error),
      }
    }
    // A bruttolöneavdrag of the same amount is the pre-fix workaround and now
    // lowers the tax base twice. It can also be a real bruttolöneavdrag, so
    // this warns on every calculation until the row is gone, never blocks.
    doubleBenefitAdjustments.push(
      ...describeDoubleBenefitAdjustments(
        `${emp.first_name} ${emp.last_name}`,
        collectDescribedLines((sre.line_items || []) as Array<Record<string, unknown>>, derivedRecurringRows, derivedPayInputRows),
        benefitResolution.benefits,
      ),
    )

    // 8f. Run the engine for this employee. Deductions that reach engångsbelopp
    //     at more than one percentage cannot be split by any rule
    //     (one-off-tax.ts splitTaxableIncome): refuse by name rather than a 500.
    //     Nothing has been written yet.
    const paidDays = payslipPaidDays(emp.salary_type, run as RunDeviationSource)
    const benefitTypes = lineTypesWithRole('benefit')
    // What the engine counts in the avgiftsunderlag. It takes every absence row,
    // sick_day15_plus too, which is flagged as outside it.
    const paysAvgift = (li: (typeof lineItems)[number]) => li.isTaxable && li.amount > 0
    // Hourly pay: sjuklön that the karensavdrag takes all of is pay for no day.
    // Not for monthly pay, where the karensavdrag can be made on the salary.
    const sickPayCancelled =
      hourlyPay &&
      sumOre(manualLineItems.filter((li) => li.itemType === 'sick_karens' || (li.itemType === 'sick_day2_14' && li.amount > 0)).map((li) => li.amount)) === 0
    // Typed or sent in finished, so without a date. Not the engine's Step 1:
    // the stored pay type can be the one before a switch.
    const undatedRows = manualLineItems.filter(
      (li) =>
        paysAvgift(li) &&
        !(li.itemType === 'sick_day2_14' && sickPayCancelled) &&
        li.itemType !== 'semesterersattning' &&
        !benefitTypes.includes(li.itemType) &&
        !isBaseSalaryDisplayLine(li.itemType, [emp.salary_type]),
    )
    const registeredDays = employeeAbsence?.periodDays ?? []
    const absentDates = registeredDays.filter((day) => ['sick', 'vab', 'parental'].includes(day.absence_type)).map((day) => day.absence_date)
    if (payLinesAsGiven) {
      // A row sent in finished can pay for every registered day of its kind,
      // the late ones included, and one of no kind (other, bonus) for any.
      // A day no row type is for (pregnancy, study) comes on any absence row.
      const kinds = new Set<string>(undatedRows.map((li) => SENT_ROW_KIND[li.itemType] ?? 'any'))
      if (hourlyPay && manualLineItems.some((li) => li.itemType === 'hourly_salary' && paysAvgift(li))) kinds.add('worked')
      const absenceRowSent = [...kinds].some((kind) => kind !== 'worked')
      const paidFor = (kind: string) => kinds.has(kind) || kinds.has('any') || (absenceRowSent && !SENT_ROW_KINDS.has(kind))
      paidDates.push(...registeredDays.filter((day) => paidFor(day.absence_type)).map((day) => day.absence_date))
      if (paidFor('worked')) paidDates.push(...employeeWorkedDays.map((day) => day.work_date))
    } else {
      if (hourlyPay) paidDates.push(...workedDayRows.map((day) => day.work_date))
      // Sjuklön for hourly pay, where no salary runs on to deduct from.
      if (absenceRows.some((row) => row.item_type === 'sick_day2_14' && row.amount > 0)) paidDates.push(...absenceResult.sickPayDates)
      // Semesterersättning paid with the salary is also for the hours of sick, VAB and parental days.
      if (emp.vacation_rule === 'semesterersattning' && absenceResult.qualifyingAbsenceHours > 0) paidDates.push(...absentDates)
    }
    // Paid out in money, vacation was earned from the first day, unless the
    // row is marked as this payslip's own. Where it is paid with every salary
    // the calculation pays that itself, so a typed row is for something else.
    const vacationPaidOut = manualLineItems.filter(
      (li) => li.itemType === 'semesterersattning' && li.amount > 0 && !li.settlesVariableVacationPay,
    )
    if (vacationPaidOut.length > 0) {
      // Sent in finished, the two are told apart by the amount (the engine's
      // Step 4b): what the pay beside it earns, then the registered absence,
      // and above that vacation from before. A krona a row is rounding.
      const paidWithSalary = payLinesAsGiven && emp.vacation_rule === 'semesterersattning'
      const rate = resolveVacationPayRate(emp.vacation_days_per_year, emp.vacation_pay_rate)
      const pay = sumOre(lineItems.filter((li) => li.isVacationBasis && li.itemType !== 'semesterersattning').map((li) => li.amount))
      const absence = multiplyOre(emp.hourly_rate || 0, absenceResult.qualifyingAbsenceHours)
      const sent = sumOre(vacationPaidOut.map((li) => li.amount)) - vacationPaidOut.length
      if (paidWithSalary && sent > multiplyOre(pay, rate)) paidDates.push(...absentDates)
      if (!paidWithSalary || sent > multiplyOre(roundOre(pay + absence), rate)) paidDates.push(emp.employment_start)
    }
    // Förmåner, after what the employee paid for them, and recurring lines are
    // the month's, also where the hours are the month before's.
    const paidForTheMonth =
      benefitResolution.benefits.taxableTotal > 0 ||
      derivedRecurringRows.map(engineLine).some((li) => !benefitTypes.includes(li.itemType) && paysAvgift(li))
    const otherDays = otherDaysPaidFor({
      dates: paidDates,
      windows: [
        ...variablePayEarnedOn.map((earlier) => earlier.days),
        ...(paidForTheMonth ? [monthWindow(run.period_year, run.period_month)] : []),
      ],
      undatedAdditions: undatedVacationPay || undatedRows.length > 0,
      deviation,
    })
    // False when all it pays for is dated elsewhere: late hours or a förmån alone, say.
    // Given lines hold their base pay as rows; the hours and the salary on the payslip pay nothing there.
    const ownDaysPaid =
      (!payLinesAsGiven && (hourlyPay ? (derivedHoursWorked ?? 0) > 0 || enteredHours > 0 : Number(runMonthlySalary) > 0)) ||
      undatedVacationPay ||
      manualLineItems.some((li) => !benefitTypes.includes(li.itemType) && paysAvgift(li))
    const coverage = certificateCoverage(emp, paidDays, otherDays, ownDaysPaid)
    // An earlier payslip with avgifter may have paid for late days outside the certificate.
    const certificate = coverage === 'whole' && variablePayEarnedOn.some((earlier) => !earlier.withoutAvgifter) ? 'part' : coverage
    let result: ReturnType<typeof calculateSalary>
    try {
      result = calculateSalary(
        {
          employmentType: emp.employment_type,
          salaryType: emp.salary_type,
          monthlySalary: runMonthlySalary || 0,
          hourlyRate: emp.hourly_rate || undefined,
          hoursWorked: hourlyPay ? pricedHours || undefined : sre.hours_worked || undefined,
          employmentDegree: emp.employment_degree,
          taxTableNumber: emp.tax_table_number,
          taxColumn: emp.tax_column || 1,
          isSidoinkomst: emp.is_sidoinkomst,
          jamkningPercentage: emp.jamkning_percentage,
          jamkningValidFrom: emp.jamkning_valid_from,
          jamkningValidTo: emp.jamkning_valid_to,
          fSkattStatus: emp.f_skatt_status,
          ...(emp.sports_compensation === true ? { sportsCompensation: true } : {}),
          ...(certificate === 'whole' ? { foreignSocialInsurance: true } : {}),
          extraTaxAmount: emp.extra_tax_amount ?? null,
          extraTaxPercentage: emp.extra_tax_percentage ?? null,
          personnummer: emp.personnummer,
          paymentDate: run.payment_date,
          vacationRule: emp.vacation_rule,
          vacationDaysPerYear: emp.vacation_days_per_year,
          semestertillaggRate: emp.semestertillagg_rate,
          vacationPayRate: emp.vacation_pay_rate ?? null,
          // Hourly pay's semesterlönegrundande frånvaro (Semesterlagen 16 b §);
          // absent when there is none, so such an input reads as before.
          qualifyingAbsenceHours: absenceResult.qualifyingAbsenceHours > 0 ? absenceResult.qualifyingAbsenceHours : undefined,
          dailyDivisor: dailyDivisor(emp.workdays_per_week),
          vaxaStodEligible: emp.vaxa_stod_eligible,
          vaxaStodStart: emp.vaxa_stod_start,
          vaxaStodEnd: emp.vaxa_stod_end,
          ...(rdEmployeeIds.includes(emp.id) ? { rdDeduction: true } : {}),
          lineItems,
          periodStart,
          periodEnd,
          employmentStart: emp.employment_start,
          employmentEnd: emp.employment_end,
          roundNetToWholeKrona,
          calculationPolicy,
          ...(payLinesAsGiven ? { payLinesAsGiven: true } : {}),
        },
        config,
        taxRates,
      )
    } catch (err) {
      if (err instanceof OneOffTaxAllocationError) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          details: { issues: [`${employeeName}: ${err.message}`], reason: 'one_off_tax_several_rates' },
        }
      }
      throw err
    }
    if (result.vaxaStodRefund) vaxaStodRefundEmployees.push(employeeName)
    if (lineItems.some((li) => li.isNetDeduction && li.amount > 0)) netRepayments.push(employeeName)
    if (result.personnummerUnreadable) unreadablePersonnummerEmployees.push(employeeName)
    const isSports = result.avgifterCategory === SPORTS_COMPENSATION_CATEGORY
    const year = sportsYear.get(emp.id)
    if (year && reachesSportsCompensationLimit(year.paid + result.taxableIncome, config.prisbasbelopp)) {
      if (isSports) sportsLimitReached.push(employeeName)
      else if (year.exempt > 0) sportsEarlierUnpaid.push(employeeName)
    }
    const corrected = correctedPayslips.get(emp.id)
    const readsFSkatt = isFSkattPayslip({ avgifter_basis: result.avgifterBasis, avgifter_category: result.avgifterCategory })
    if (corrected?.paidWithFSkatt === true && !readsFSkatt) fSkattDroppedByCorrection.push(employeeName)
    if (corrected?.paidWithFSkatt === false && readsFSkatt && result.taxableIncome !== 0) fSkattAddedByCorrection.push(employeeName)
    if (corrected?.wasSports && !isSports && !readsFSkatt) sportsDroppedByCorrection.push(employeeName)
    if (corrected?.hadAvgifter && isSports) sportsAddedByCorrection.push(employeeName)
    const isForeignInsured = result.avgifterCategory === FOREIGN_SOCIAL_INSURANCE_CATEGORY
    // Kept with the calculation: the review before approval warns from it (run-review.ts).
    const uncovered =
      !isSports && !readsFSkatt && (certificate === 'expired' || certificate === 'part')
        ? { coverage: certificate, from: emp.foreign_social_insurance_from, to: emp.foreign_social_insurance_to }
        : null
    // An avgiftsunderlag adjusted to 0 kr by hand carries no avgifter, whatever the certificate says.
    const adjustedToZero = adjustedToNoAvgiftUnderlag({
      avgifter_basis: result.avgifterBasis,
      avgifter_category: result.avgifterCategory,
      avgifter_basis_override: sre.avgifter_basis_override,
    })
    if (!isSports && !readsFSkatt && !adjustedToZero) {
      const dated = `${employeeName} (${emp.foreign_social_insurance_from} till ${emp.foreign_social_insurance_to})`
      if (certificate === 'expired') certificateExpired.push(dated)
      if (certificate === 'part') certificatePartly.push(dated)
      if (corrected?.wasForeignInsured && !isForeignInsured) foreignInsuranceDroppedByCorrection.push(employeeName)
    }
    if (corrected?.hadAvgifter && isForeignInsured) foreignInsuranceAddedByCorrection.push(employeeName)
    // The breakdown names where the variable vacation pay came from, next to
    // the additions it is part of.
    if (variableVacationPayStep) {
      const grossIndex = result.steps.findIndex((step) => step.label === 'Bruttolön')
      result.steps.splice(grossIndex === -1 ? result.steps.length : grossIndex, 0, variableVacationPayStep)
    }
    // And every input of the pay derived from the vacation days, in the same
    // place, so a person can check each figure (vacation-days-pay.ts).
    if (vacationPaySteps.length > 0) {
      const grossIndex = result.steps.findIndex((step) => step.label === 'Bruttolön')
      result.steps.splice(grossIndex === -1 ? result.steps.length : grossIndex, 0, ...vacationPaySteps)
    }

    // Aggregated absence counts derived from per-day records.
    const sickDays = absenceResult.aggregated.sickDays
    const vabDays = absenceResult.aggregated.vabDays
    const parentalDays = absenceResult.aggregated.parentalDays
    const vacationDaysTaken = roundPaidDays(
      enteredVacationLines.reduce((sum, li) => sum + ((li.quantity as number) || 0), 0) + calendarDaysOff,
    )
    // The vacation lines hold days off; the ledger counts paid days. Frozen
    // on the row so a later change to the schedule never re-counts this
    // payslip's leave (Semesterlagen 12 a §, vacation-net-days.ts).
    const vacationPaidDaysPerDayOff = paidDaysPerDayOff(emp.vacation_days_per_year, emp.workdays_per_week)

    // Keep raw engine figures for the calculation trace, but snapshots and
    // run totals must use the same effective values (review-step overrides
    // applied) as the booking, the payslip and the bank file.
    const accrualAvgifter = vacationAccrualAvgifter({
      vacation_accrual: result.vacationAccrual,
      avgifter_rate: result.avgifterRate,
      avgifter_basis: result.avgifterBasis,
      avgifter_category: result.avgifterCategory,
      avgifter_basis_override: sre.avgifter_basis_override,
    })
    const effective = effectiveRow({
      gross_salary: result.grossSalary,
      tax_withheld: result.taxWithheld,
      tax_withheld_override: sre.tax_withheld_override,
      net_salary: result.netSalary,
      avgifter_basis: result.avgifterBasis,
      avgifter_category: result.avgifterCategory,
      avgifter_amount: result.avgifterAmount,
      avgifter_amount_override: sre.avgifter_amount_override,
      vacation_accrual: result.vacationAccrual,
      vacation_accrual_avgifter: accrualAvgifter,
    })
    const effectiveTax = effective.tax_withheld
    const effectiveNet = effective.net_salary

    // 8g. Queue the per-employee row. Mirrors calendar-derived hours into the
    //     hours_worked snapshot column so downstream code (reports, storno via
    //     correct/route) sees a consistent value. Only these columns are
    //     written (step 9e), and only onto the row as step 0 read it: an
    //     input stored meanwhile, such as this month's salary, is kept, and
    //     the calculation that missed it is refused.
    // Given lines: an hourly payslip's hours are the quantities on its Timlön rows.
    // A calendar's sum whose days are all gone is cleared (8b2).
    const givenHours = payLinesAsGiven && hourlyPay ? givenBaseHours(manualRows) : null
    const snapshotHoursWorked =
      givenHours !== null
        ? givenHours
        : derivedHoursWorked !== null && derivedHoursWorked > 0
          ? derivedHoursWorked
          : calendarSumGone
            ? null
            : sre.hours_worked
    // Where they came from, written with them (entered-hours-warnings.ts): the
    // calendar's sum, or a total given or cleared; kept hours keep their word.
    const snapshotHoursFromCalendar =
      givenHours !== null || calendarSumGone
        ? false
        : (derivedHoursWorked !== null && derivedHoursWorked > 0) || storedCalendarSum
          ? true
          : (sre.hours_worked_from_calendar ?? null)
    const rosterColumns = {
      salary_type: emp.salary_type,
      // A swapped pay type's monthly salary, with the snapshot: step 9a
      // swaps only the display line.
      ...(swapsBaseLine ? { monthly_salary: runMonthlySalary } : {}),
      hours_worked: snapshotHoursWorked,
      hours_worked_from_calendar: snapshotHoursFromCalendar,
      // The hourly rate and degree this payslip was priced on, for a
      // correction of it (pricedRateAndDegree). A correction keeps the ones
      // it copied from the paid payslip, or none.
      ...(correctedRunId
        ? {}
        : { priced_hourly_rate: emp.hourly_rate ?? null, priced_employment_degree: emp.employment_degree }),
      gross_salary: result.grossSalary,
      gross_deductions: result.grossDeductions,
      benefit_values: result.benefitValues,
      taxable_income: result.taxableIncome,
      tax_withheld: result.taxWithheld,
      // The förhöjt skatteavdrag part of tax_withheld, frozen so a payslip
      // downloaded again later prints the same split (lib/salary/extra-tax.ts).
      extra_tax_withheld: result.extraTaxWithheld,
      net_deductions: result.netDeductions,
      net_salary: result.netSalary,
      avgifter_rate: result.avgifterRate,
      avgifter_amount: result.avgifterAmount,
      avgifter_basis: result.avgifterBasis,
      avgifter_category: result.avgifterCategory,
      vacation_accrual: result.vacationAccrual,
      vacation_accrual_avgifter: accrualAvgifter,
      tax_table_number: emp.tax_table_number,
      tax_column: emp.tax_column,
      tax_table_year: paymentYear,
      sick_days: sickDays,
      vab_days: vabDays,
      parental_days: parentalDays,
      vacation_days_taken: vacationDaysTaken,
      vacation_paid_days_per_day_off: vacationPaidDaysPerDayOff,
      // The breakdown is the proof of a calculation (calculation-state.ts).
      // Without a readable personnummer the avgifter are a placeholder, so
      // the row gets none: the run reads stale, and review, approval,
      // booking and the AGI refuse it until a calculation that can read it.
      calculation_breakdown: result.personnummerUnreadable
        ? null
        : { steps: result.steps, ...(uncovered ? { a1_certificate: uncovered } : {}) },
      ytd_gross: roundOre((ytdByEmployee.get(sre.employee_id)?.gross || 0) + result.grossSalary),
      ytd_tax: roundOre((ytdByEmployee.get(sre.employee_id)?.tax || 0) + effectiveTax),
      ytd_net: ytdByEmployee.get(sre.employee_id)?.net === null ? null : roundOre((ytdByEmployee.get(sre.employee_id)?.net ?? 0) + effectiveNet),
    }
    rosterWrites.push({ id: sre.id, readAt: sre.updated_at, columns: rosterColumns })

    // 8h. The engine's own 'semesterersattning' line item (derived on every
    //     calculate). Replaced by provenance, not by item_type: a
    //     semesterersättning line the operator entered by hand (final
    //     settlement, engångsskatt) survives and was fed to the engine above.
    const vacationCompensationRows: Array<Record<string, unknown>> = []
    if (result.vacationCompensation > 0) {
      vacationCompensationRows.push({
        salary_run_employee_id: sre.id,
        company_id: companyId,
        item_type: 'semesterersattning',
        calculation_source: VACATION_COMPENSATION_SOURCE,
        description: 'Semesterersättning',
        quantity: 1,
        amount: roundOre(result.vacationCompensation),
        ...payslipLineFlags('semesterersattning'),
        account_number: null,
        sort_order: 50,
      })
    }

    // 8i. The derived 'oresavrundning' line item: the
    //     rounding is not pay, not tax base, not avgift basis; it exists so
    //     the payslip shows the whole-krona step and the booking gets its 3740
    //     debit (credit when net_rounding = nearest rounded down). The old row
    //     is deleted unconditionally (step 9c) so toggling the setting off (or
    //     a net that lands on a whole krona) leaves no stale row behind.
    const roundingRows: Array<Record<string, unknown>> = []
    if (result.netRounding !== 0) {
      roundingRows.push({
        salary_run_employee_id: sre.id,
        company_id: companyId,
        item_type: 'oresavrundning',
        description: 'Öresavrundning',
        quantity: 1,
        amount: roundOre(result.netRounding),
        ...payslipLineFlags('oresavrundning'),
        account_number: null,
        sort_order: 900,
      })
    }

    derivedLineRows.push(
      ...hourlyLineRows,
      ...derivedBenefitRows,
      ...derivedRecurringRows,
      ...derivedPayInputRows,
      ...absenceRows,
      ...derivedPremiumRows,
      ...vacationCompensationRows,
      ...variableVacationPayRows,
      ...vacationPayRows,
      ...roundingRows,
    )

    totalGross += result.grossSalary
    totalTax += effectiveTax
    totalNet += effectiveNet
    totalAvgifter += effective.avgifter_amount
    totalVacationAccrual += result.vacationAccrual
    totalEmployerCost += effective.employer_cost
  }

  // 8z. Absence that cannot be priced (8a): refuse the run, naming every
  //     employee, before anything is written.
  if (absenceInputIssues.length > 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { issues: absenceInputIssues, reason: 'absence_input_incomplete' },
    }
  }
  //     Given lines that deduct an hourly employee's absence: the same.
  if (givenHourlyDeductionIssues.length > 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: {
        issues: givenHourlyDeductionIssues.map((issue) => `${issue}: ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`),
        reason: 'hourly_absence_deduction',
      },
      messageSv: `${givenHourlyDeductionIssues.join('; ')}. ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE}`,
      messageEn: `${givenHourlyDeductionIssues.join('; ')}. ${GIVEN_HOURLY_ABSENCE_DEDUCTION_MESSAGE_EN}`,
    }
  }
  //     Vacation days that could not be priced: refuse the run, naming every
  //     employee and what to do, before anything is written.
  if (vacationPayIssues.length > 0) {
    return {
      ok: false,
      code: 'SALARY_RUN_VACATION_PAY_UNDETERMINED',
      details: { reason: 'vacation_pay_undetermined', issues: vacationPayIssues },
      messageSv: vacationPayIssues.map((issue) => `${issue.employee}: ${issue.message}`).join(' '),
      messageEn: vacationPayIssues.map((issue) => `${issue.employee}: ${issue.message_en}`).join(' '),
    }
  }
  if (variableVacationPayWithSalaryIssues.length > 0) {
    return {
      ok: false,
      code: 'SALARY_RUN_VARIABLE_VACATION_PAY_WITH_SALARY_INVALID',
      details: { reason: 'variable_vacation_pay_with_salary_invalid', issues: variableVacationPayWithSalaryIssues },
      messageSv: variableVacationPayWithSalaryIssues.map((issue) => `${issue.employee}: ${issue.message}`).join(' '),
      messageEn: variableVacationPayWithSalaryIssues.map((issue) => `${issue.employee}: ${issue.message_en}`).join(' '),
    }
  }

  // 9-. The save begins (begin_salary_run_save): in one statement, while the
  //     run is still a draft and every roster row is still as step 0 read
  //     it, the run is held by a save token of this calculation's. A row
  //     that moved since (an input write's clear, or another calculation of
  //     the run that saved first), a row added or removed, or a run that left
  //     draft (approved from draft meanwhile) refuses this calculation before
  //     it writes anything: the clear has left the run stale, the other
  //     calculation's figures stand, or the approved run keeps what it was
  //     approved with. Every write below names the token (heldToSave) and is
  //     refused once another save has taken the run over, and approval
  //     refuses the run until the last write (10) clears the token: no
  //     approval lands in the middle of this save. What lands on a roster
  //     row after the begin meets the row's own save (9e).
  const { data: saveToken, error: beginError } = await supabase.rpc('begin_salary_run_save', {
    p_company_id: companyId,
    p_salary_run_id: id,
    p_roster: runEmployees.map((sre) => ({ id: sre.id, updated_at: sre.updated_at })),
  })
  if (beginError) {
    return { ok: false, code: 'DATABASE_ERROR', details: beginError }
  }
  if (typeof saveToken !== 'string' || !saveToken) {
    return { ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' }
  }
  const token: string = saveToken

  // 9. Write what the loop derived. Every employee was priced without a
  //    refusal, so from here the writes are the whole calculation: a handful
  //    of statements whatever the roster size, one update per roster row,
  //    and the per-employee display fixes that only touch rows when
  //    something changed. A failure from here on stops the calculation and
  //    clears the run's calculation: the run can hold derived rows and
  //    roster rows of this calculation beside an earlier one's, under an
  //    earlier calculation's totals, so it reads stale until it is
  //    calculated again, and the next calculation deletes and rewrites every
  //    derived row, so it repairs whatever a failed one left.
  //    The clear holds to this save too: a save another calculation has
  //    taken over (a later begin, finished or not) stops without it, since
  //    the run is the other save's now.
  const stopWriting = async (failure: RunSalaryCalculationResult): Promise<RunSalaryCalculationResult> => {
    const takenOver = { ok: false as const, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' }
    if (!failure.ok && saveTakenOver(failure.details)) return takenOver
    const { error: clearError } = await heldToSave(
      onlyOpenRuns(supabase.from('salary_run_employees').update({ ...calculationClearedColumn() })),
      token,
    )
      .eq('salary_run_id', id)
      .eq('company_id', companyId)
    if (saveTakenOver(clearError)) return takenOver
    return clearError ? { ok: false, code: 'DATABASE_ERROR', details: clearError } : failure
  }
  //
  // 9a. Stale pay-type snapshots: old Grundlön/Timlön line deleted, new one
  //     inserted (lib/salary/base-salary-line.ts). The snapshot itself is
  //     rewritten with the row in 9e, still last.
  for (const sre of staleSalaryTypeRows) {
    const emp = sre.employee
    const hourly = emp.salary_type === 'hourly'
    const { error: refreshError } = await swapBaseSalaryLine(supabase, {
      companyId,
      salaryRunEmployeeId: sre.id,
      salaryType: emp.salary_type,
      amount: hourly ? multiplyOre(emp.hourly_rate || 0, sre.hours_worked || 0) : 0,
      quantity: hourly ? (sre.hours_worked ?? null) : null,
      unitPrice: hourly ? (emp.hourly_rate ?? null) : null,
    }, heldToSaveOf(token))
    if (refreshError) {
      return stopWriting({ ok: false, code: 'DATABASE_ERROR', details: refreshError })
    }
  }

  // 9b. Grundlön amounts that changed. Display-only, so, as before, a failed
  //     update does not fail the calculation: the next one rewrites it.
  for (const { salaryRunEmployeeId, amount } of monthlyLineAmounts) {
    await heldToSave(supabase.from('salary_line_items').update({ amount }), token)
      .eq('salary_run_employee_id', salaryRunEmployeeId)
      .eq('company_id', companyId)
      .eq('item_type', 'monthly_salary')
  }
  //     Stored flags that were not the type's. Not display: the booking reads
  //     them, so a row that stays wrong fails the calculation.
  for (const { id: lineId, itemType } of lineFlagFixes) {
    const { error: flagError } = await heldToSave(
      supabase.from('salary_line_items').update({ ...payslipLineFlags(itemType) }),
      token,
    )
      .eq('id', lineId)
      .eq('company_id', companyId)
    if (flagError) return stopWriting({ ok: false, code: 'DATABASE_ERROR', details: flagError })
  }

  // 9c. Delete every row the calculation derives, for the whole roster: the
  //     calculated absence and premium types and the öresavrundning row, the
  //     förmån, recurring and pay-input rows (by back-link), every row carrying the
  //     engine's provenance (its semesterersättning row and the vacation rows
  //     priced from vacation days: calculation_source is only ever written by
  //     the calculation, NULL is manual), and the Timlön rows the loop
  //     re-derived from the calendar. One statement each, one after the
  //     other (a query builder runs when it is awaited).
  const rosterRowIds = roster.map((sre) => sre.id as string)
  const derivedRowDeletes =
    rosterRowIds.length === 0
      ? []
      : [
          heldToSave(supabase.from('salary_line_items').delete(), token)
            .in('salary_run_employee_id', rosterRowIds)
            .eq('company_id', companyId)
            // Given lines: the absence and premium rows are the caller's, not derived.
            .in('item_type', payLinesAsGiven ? ['oresavrundning'] : [...DERIVED_ABSENCE_TYPES, ...DERIVED_PREMIUM_TYPES, 'oresavrundning']),
          heldToSave(supabase.from('salary_line_items').delete(), token)
            .in('salary_run_employee_id', rosterRowIds)
            .eq('company_id', companyId)
            .not('source_benefit_id', 'is', null),
          heldToSave(supabase.from('salary_line_items').delete(), token)
            .in('salary_run_employee_id', rosterRowIds)
            .eq('company_id', companyId)
            .not('source_recurring_line_id', 'is', null),
          heldToSave(supabase.from('salary_line_items').delete(), token)
            .in('salary_run_employee_id', rosterRowIds)
            .eq('company_id', companyId)
            .not('source_pay_input_id', 'is', null),
          heldToSave(supabase.from('salary_line_items').delete(), token)
            .in('salary_run_employee_id', rosterRowIds)
            .eq('company_id', companyId)
            .not('calculation_source', 'is', null),
          ...(hourlyLineRefreshIds.length === 0
            ? []
            : [
                heldToSave(supabase.from('salary_line_items').delete(), token)
                  .in('salary_run_employee_id', hourlyLineRefreshIds)
                  .eq('company_id', companyId)
                  .eq('item_type', 'hourly_salary'),
              ]),
        ]
  for (const statement of derivedRowDeletes) {
    const { error: deleteError } = await statement
    if (deleteError) {
      return stopWriting({ ok: false, code: 'DATABASE_ERROR', details: deleteError })
    }
  }

  // 9d. Every derived row in one insert, employee by employee in roster
  //     order. The rows differ in which columns they name (only a pay input's
  //     row carries dimensions), so a column a row leaves out takes the
  //     column's default: PostgREST otherwise writes NULL there, which the
  //     NOT NULL columns refuse.
  if (derivedLineRows.length > 0) {
    const { error: insertError } = await heldToSave(
      supabase.from('salary_line_items').insert(derivedLineRows, { defaultToNull: false }),
      token,
    )
    if (insertError) {
      return stopWriting({ ok: false, code: 'DATABASE_ERROR', details: insertError })
    }
  }

  // 9e. Roster rows: one update each, carrying only the columns 8g
  //     computed. Not an upsert: its insert half needs every NOT NULL
  //     column (employment_degree, monthly_salary) and its update half
  //     would then write back the values read at the start over an edit
  //     made since. Each update holds to the row's updated_at as step 0 read
  //     it. A write to an input clears the calculation before and after it
  //     writes (invalidate-calculation.ts), and a clear moves updated_at (the
  //     sre_updated_at trigger), so a row cleared, edited or removed after
  //     the read matches nothing and the calculation is refused. Ten at a
  //     time; the first failure in roster order is reported and no further
  //     batch starts.
  for (let offset = 0; offset < rosterWrites.length; offset += ROSTER_WRITE_CONCURRENCY) {
    const batch = rosterWrites.slice(offset, offset + ROSTER_WRITE_CONCURRENCY)
    const results = await Promise.all(batch.map((write) => writeRosterRowAsRead(supabase, companyId, write, token)))
    const rosterError = results.find((r) => r.error)?.error
    if (rosterError) {
      return stopWriting({ ok: false, code: 'DATABASE_ERROR', details: rosterError })
    }
    if (results.some((r) => !r.data)) {
      return stopWriting({ ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' })
    }
  }

  // 10. Update run totals + freeze the calculation_params snapshot, the
  //     save's last write: held to the save's token, which it clears, so the
  //     run can be approved again. The company's calculation conventions
  //     ride along under salary_calculation_policy so the run keeps the
  //     conventions it was calculated with when the company changes them
  //     later.
  const { data: updatedRun, error: updateError } = await supabase
    .from('salary_runs')
    .update({
      save_token: null,
      total_gross: roundOre(totalGross),
      total_tax: roundOre(totalTax),
      total_net: roundOre(totalNet),
      total_avgifter: roundOre(totalAvgifter),
      total_vacation_accrual: roundOre(totalVacationAccrual),
      total_employer_cost: roundOre(totalEmployerCost),
      calculation_params: {
        ...serializePayrollConfig(config),
        salary_calculation_policy: calculationPolicy,
        // Only when on, so a run calculated without it keeps its snapshot shape.
        ...supportSnapshot,
        // Likewise only when somebody's month was confirmed.
        ...rdSnapshot,
        // Likewise only under 'remeasure': an accrual run's snapshot is unchanged.
        ...(remeasureVacationLiability ? { [VACATION_LIABILITY_METHOD_PARAM]: 'remeasure' } : {}),
        // The calendar sums hours_worked holds (8b2), for the next
        // calculation; only with hourly pay priced or such a sum kept.
        ...(pricesHourlyPay || Object.keys(hoursFromCalendar).length > 0
          ? { [HOURS_FROM_CALENDAR_PARAM]: hoursFromCalendar }
          : {}),
      },
    })
    .eq('id', id)
    // Defense-in-depth: scope the write to the company explicitly. The
    // first SELECT confirmed `company_id = companyId` for this id, but the
    // CLAUDE.md rule is that every write carries the filter so the
    // intent is explicit at the SQL layer even if upstream code is later
    // refactored.
    .eq('company_id', companyId)
    .eq('save_token', token)
    .select()
    .maybeSingle()

  if (updateError) {
    return stopWriting({ ok: false, code: 'DATABASE_ERROR', details: updateError })
  }
  if (!updatedRun) {
    // Another calculation's save took the run over: its figures stand.
    return { ok: false, code: 'SALARY_RUN_CALCULATE_INPUT_CHANGED' }
  }

  // 11. Warnings: non-blocking annotations the caller should surface.
  const warnings: string[] = []
  // The English of a warning that has one, by its place in warnings.
  const englishAt = new Map<number, string>()
  const pushBilingual = (warning: BilingualWarning | null) => {
    if (!warning) return
    englishAt.set(warnings.length, warning.en)
    warnings.push(warning.sv)
  }
  // First: it is the one warning that stops the run.
  if (unreadablePersonnummerEmployees.length > 0) {
    warnings.push(
      `Personnumret kunde inte läsas för ${unreadablePersonnummerEmployees.join(', ')}, så arbetsgivaravgiften, som beror på åldern, är inte beräknad. ` +
        'Beräkna om lönekörningen: den kan inte godkännas, bokföras eller deklareras innan dess. Kvarstår felet, kontakta supporten.',
    )
  }
  if (taxTableSource === 'fallback') {
    warnings.push(
      `Skatteverkets skattetabell-API är inte nåbart: beräkningen använder lokal reservdata för ${paymentYear}. Kontrollera att Skatteverket inte publicerat ändringar innan lönekörningen bokförs.`,
    )
  } else if (taxTableSource === 'mixed') {
    warnings.push(
      `Skatteverkets skattetabell-API svarade bara delvis: vissa skattetabeller kommer från lokal reservdata för ${paymentYear}. Kontrollera att Skatteverket inte publicerat ändringar innan lönekörningen bokförs.`,
    )
  }
  pushBilingual(lastYearsTaxTableWarning(await tablesLeftFromLastYear, run.payment_date))
  if (lakarintygEmployees.length > 0) {
    warnings.push(
      `Läkarintyg krävs från och med dag 8: ${lakarintygEmployees.join(', ')}. ` +
        `Kontrollera att läkarintyg finns innan lönekörningen godkänns.`,
    )
  }
  if (fkReportingEmployees.length > 0) {
    warnings.push(
      `Försäkringskassan tar över sjuklön från dag 15: ${fkReportingEmployees.join(', ')}. ` +
        `Säkerställ att anmälan till FK är gjord.`,
    )
  }
  if (lateDayEmployees.length > 0) {
    warnings.push(
      `Dagar från en tidigare period räknas med den här körningens lön, lönetyp, sysselsättningsgrad och schema: ${lateDayEmployees.join(', ')}. ` +
        'Har något av det ändrats sedan dagarna inträffade, justera skillnaden med en egen rad på lönebeskedet.',
    )
    // A correction takes late days only to replace a deduction typed by hand
    // into the paid run it corrects (lib/salary/late-days.ts).
    if ((run as { corrects_run_id?: string | null }).corrects_run_id) {
      warnings.push(
        'Dagarna från en tidigare period dras här i en rättelse av en utbetald körning. Det stämmer bara när samma avdrag redan gjordes för hand ' +
          'i den utbetalda körningen och den raden tas bort här; annars ska dagarna dras i nästa ordinarie lönekörning.',
      )
    }
  }
  if (handLinesBesideLateDays.length > 0) {
    warnings.push(
      `Den handskrivna avdragsraden från den utbetalda körningen finns kvar bredvid dagarna från en tidigare period: ${handLinesBesideLateDays.join(', ')}. ` +
        'Gäller raden samma dagar, ta bort den och beräkna om, annars dras dagarna två gånger.',
    )
  }
  pushBilingual(
    unreadAbsenceWarning(
      roster.flatMap((sre) => {
        const days = unreadAbsenceLoad.value.byEmployee.get(sre.employee.id)
        return days ? [{ employee: `${sre.employee.first_name} ${sre.employee.last_name}`, days }] : []
      }),
      unreadAbsenceLoad.value.monthBeforeFree && deviation.start === periodStart && deviation.end === periodEnd,
    ),
  )
  for (const warning of premiumDaysWarnings(premiumDaysToCheck)) pushBilingual(warning)
  pushBilingual(enteredHoursWithoutDeviationsWarning(enteredHoursWithoutDeviations))
  pushBilingual(enteredHoursReplacedWarning(enteredHoursReplaced))
  pushBilingual(calendarHoursGoneWarning(calendarHoursGone))
  if (unsentRegisteredLines.length > 0) {
    warnings.push(
      `Förmåner och stående lönerader läggs inte på en lönekörning vars lönerader kommer från ett annat system, och de här finns registrerade utan någon skickad rad av samma typ: ${unsentRegisteredLines.join(', ')}. ` +
        'En förmån eller ett avdrag som gäller den här månaden ska skickas som rad, annars saknas den på lönebeskedet. En förmån eller ett bruttolöneavdrag ändrar även skatteavdraget, arbetsgivaravgifterna och arbetsgivardeklarationen, och ett avdrag för löneväxling även pensionsavsättningen.',
    )
  }
  if (unregisteredSentAbsence.length > 0) {
    warnings.push(
      `Frånvaroraderna som skickats saknar registrerade dagar i perioden: ${unregisteredSentAbsence.join(', ')}. ` +
        'Registrera dagarna i frånvaroregistret, som det här läses från och inte från raderna: för VAB och föräldraledighet arbetsgivardeklarationens frånvarouppgifter och gränsen på 120 semesterlönegrundande dagar, ' +
        'för sjukfrånvaro påminnelserna om läkarintyg från dag 8 och anmälan till Försäkringskassan från dag 15, och för timavlönade de semesterlönegrundande timmarna.',
    )
  }
  if (hourlyKarensEmployees.length > 0) {
    warnings.push(
      `Karensavdraget för timavlönade bygger på Timmar per vecka hos den anställda: ${hourlyKarensEmployees.join(', ')}. ` +
        `Är det inte den genomsnittliga veckoarbetstiden, ändra Timmar per vecka och beräkna om.`,
    )
  }
  const doubleAdjustmentWarning = doubleBenefitAdjustmentWarning(doubleBenefitAdjustments)
  if (doubleAdjustmentWarning) warnings.push(doubleAdjustmentWarning)
  pushBilingual(lastYearsCarBenefitWarning(lastYearsCarBenefits, run.payment_date))
  const vaxaStodWarning = vaxaStodRefundWarning(vaxaStodRefundEmployees)
  if (vaxaStodWarning) warnings.push(vaxaStodWarning)
  // On for the company and ticked for nobody: the run claims nothing, which
  // the person who switched it on should hear before filing.
  if (regionalSupport && runEmployees.length > 0 && supportAreaEmployeeIds.length === 0) {
    pushBilingual({
      sv:
        'Regionalt stöd är påslaget, men ingen anställd i körningen är markerad med Arbetar i stödområdet, så inget avdrag görs. ' +
        'Markera dem som bara arbetar vid ett fast driftställe i stödområdet och beräkna om.',
      en:
        'Regional support is on, but no employee in the run is ticked as Works in the support area, so no deduction is made. ' +
        'Tick those who work only at a permanent establishment in the support area and calculate again.',
    })
  }
  const calculatedRows = new Map(rosterWrites.map((write) => [write.id, write.columns]))
  for (const warning of rdMonthWarnings(
    runEmployees.map((sre) => ({ ...sre, ...calculatedRows.get(sre.id) }) as unknown as RdMonthPayslip),
    payoutMonth,
    { ...serializePayrollConfig(config), ...rdSnapshot },
    rdMonthsMissing.months,
  )) {
    pushBilingual(warning)
  }
  if (pricedFromEmployeeToday.length > 0) {
    const names = pricedFromEmployeeToday.join(', ')
    pushBilingual({
      sv:
        `Timlön och sysselsättningsgrad kommer från den anställdas uppgifter i dag, inte från månaden som rättas, eftersom lönebeskedet som rättas inte har dem sparade: ${names}. ` +
        'Har de ändrats sedan dess, justera skillnaden med en egen rad på lönebeskedet.',
      en:
        `The hourly rate and employment degree come from the employee's details today, not from the month being corrected, because the payslip being corrected does not have them saved: ${names}. ` +
        'If they have changed since, adjust the difference with a line of its own on the payslip.',
    })
  }
  if (supportChangedSinceCorrected.length > 0) {
    const names = supportChangedSinceCorrected.join(', ')
    pushBilingual({
      sv:
        `Avdraget för regionalt stöd räknas inte på samma anställda som i körningen som rättas: ${names}. ` +
        'Rättelsen läser bolagets inställning och markeringen Arbetar i stödområdet som de är i dag. Stämmer de inte för månaden som rättas, ändra dem och beräkna om.',
      en:
        `The regional support deduction does not count the same employees as the run being corrected: ${names}. ` +
        'The correction reads the company setting and the tick Works in the support area as they are today. If they are not right for the month being corrected, change them and calculate again.',
    })
  }
  if (standingRowsDroppedByCorrection.length > 0) {
    const names = standingRowsDroppedByCorrection.join(', ')
    pushBilingual({
      sv:
        `Månaden som rättas hade förmåner eller återkommande lönerader som rättelsen räknar utan: ${names}. ` +
        'Rättelsen läser dem på den anställda som de är i dag, och där är de borttagna eller gäller andra datum. ' +
        'Ska de vara med, ändra datumen eller lägg till dem igen med Gäller från och Gäller till, och beräkna om.',
      en:
        `The month being corrected had benefits or recurring lines that the correction counts without: ${names}. ` +
        'The correction reads them on the employee as they are today, where they have been removed or have other dates. ' +
        'If they should be there, change the dates or add them again with Valid from and Valid to, and calculate again.',
    })
  }
  if (variableVacationPayEmployees.length > 0) {
    warnings.push(
      `Semesterlön för rörliga lönedelar (Semesterlagen 16 a §) har lagts till för ${variableVacationPayEmployees.join(', ')}. ` +
        `Beloppet bygger på lönekörningarna i Accounted; ta bort en manuellt inlagd rad för samma ersättning så att den inte betalas två gånger.`,
    )
  }

  if (sportsLimitReached.length > 0) {
    const names = sportsLimitReached.join(', ')
    const limit = sportsCompensationLimit(config.prisbasbelopp).toLocaleString('sv-SE')
    pushBilingual({
      sv:
        `Årets ersättning har nått ${limit} kr (ett halvt prisbasbelopp) för ${names}, så idrottsersättningen är inte längre fri från skatteavdrag och arbetsgivaravgifter. ` +
        'Ta bort markeringen Idrottsersättning på den anställda och beräkna om. Arbetsgivaravgifter ska då betalas även på det som betalats ut tidigare under året. ' +
        SPORTS_COMPENSATION_CORRECT_EARLIER.sv,
      en:
        `This year's pay has reached SEK ${limit} (half a price base amount) for ${names}, so the sports compensation is no longer free from tax withholding and employer contributions. ` +
        'Untick Sports compensation on the employee and calculate again. Employer contributions are then due on what was paid earlier in the year too. ' +
        SPORTS_COMPENSATION_CORRECT_EARLIER.en,
    })
  }
  if (sportsEarlierUnpaid.length > 0) {
    const names = sportsEarlierUnpaid.join(', ')
    const limit = sportsCompensationLimit(config.prisbasbelopp).toLocaleString('sv-SE')
    pushBilingual({
      sv:
        `Tidigare i år har ersättning betalats ut utan arbetsgivaravgifter till ${names}, och årets ersättning har nått ${limit} kr (ett halvt prisbasbelopp). ` +
        'Var det idrottsersättning ska arbetsgivaravgifter betalas även på den. ' +
        SPORTS_COMPENSATION_CORRECT_EARLIER.sv,
      en:
        `Pay without employer contributions was paid earlier this year to ${names}, and this year's pay has reached SEK ${limit} (half a price base amount). ` +
        'If it was sports compensation, employer contributions are due on that pay too. ' +
        SPORTS_COMPENSATION_CORRECT_EARLIER.en,
    })
  }
  if (fSkattDroppedByCorrection.length > 0) {
    const names = fSkattDroppedByCorrection.join(', ')
    pushBilingual({
      sv:
        `Månaden som rättas beräknades med F-skatt, och rättelsen räknar den utan F-skatt: ${names}. ` +
        F_SKATT_CHANGED_SINCE_CORRECTED.sv,
      en:
        `The month being corrected was calculated with F-skatt, and the correction counts it without F-skatt: ${names}. ` +
        F_SKATT_CHANGED_SINCE_CORRECTED.en,
    })
  }
  if (fSkattAddedByCorrection.length > 0) {
    const names = fSkattAddedByCorrection.join(', ')
    pushBilingual({
      sv:
        `Månaden som rättas beräknades utan F-skatt, och rättelsen räknar den med F-skatt: ${names}. ` +
        F_SKATT_CHANGED_SINCE_CORRECTED.sv,
      en:
        `The month being corrected was calculated without F-skatt, and the correction counts it with F-skatt: ${names}. ` +
        F_SKATT_CHANGED_SINCE_CORRECTED.en,
    })
  }
  if (sportsDroppedByCorrection.length > 0) {
    const names = sportsDroppedByCorrection.join(', ')
    pushBilingual({
      sv:
        `Månaden som rättas beräknades som idrottsersättning, och rättelsen räknar den som vanlig lön: ${names}. ` +
        'Drogs ingen skatt när lönen betalades ut, sätt skatteavdraget till 0 kr under Avancerat läge, så att rättelsen bara gäller arbetsgivaravgifterna.',
      en:
        `The month being corrected was calculated as sports compensation, and the correction counts it as ordinary pay: ${names}. ` +
        'If no tax was withheld when the pay was paid out, set the tax withholding to SEK 0 under Advanced mode, so that the correction concerns the employer contributions only.',
    })
  }
  if (sportsAddedByCorrection.length > 0) {
    const names = sportsAddedByCorrection.join(', ')
    pushBilingual({
      sv:
        `Månaden som rättas beräknades med arbetsgivaravgifter, och rättelsen räknar den som idrottsersättning utan skatt och avgifter: ${names}. ` +
        'Rättelsen läser markeringen Idrottsersättning som den är i dag. Gällde den inte för månaden som rättas, ta bort den och beräkna om.',
      en:
        `The month being corrected was calculated with employer contributions, and the correction counts it as sports compensation without tax or contributions: ${names}. ` +
        'The correction reads the tick Sports compensation as it is today. If it did not apply to the month being corrected, untick it and calculate again.',
    })
  }

  if (certificateExpired.length > 0) {
    const names = certificateExpired.join(', ')
    pushBilingual({
      sv:
        `A1-intyget har gått ut, så lönen räknas med arbetsgivaravgifter: ${names}. ` +
        'Är intyget förnyat, ändra slutdatumet på den anställde och beräkna om. Annars ta bort markeringen A1-intyg. ' +
        'Avser lönen bara arbete medan intyget gällde, slå på Inte underlag för arbetsgivaravgifter i Avancerat läge.',
      en:
        `The A1 certificate has expired, so the pay is calculated with employer contributions: ${names.replaceAll(' till ', ' to ')}. ` +
        'If the certificate has been renewed, change its end date on the employee and calculate again. Otherwise untick A1 certificate. ' +
        'If the pay is only for work while the certificate was valid, turn on Not subject to employer contributions in Advanced mode.',
    })
  }
  if (certificatePartly.length > 0) {
    const names = certificatePartly.join(', ')
    pushBilingual({
      sv:
        `A1-intyget gäller inte all tid som lönen avser, så hela lönen räknas med arbetsgivaravgifter, även för dagarna intyget gäller: ${names}. ` +
        'Sena timmar, tillägg och semesterersättning kan avse tid före månaden. Är datumen fel, ändra dem på den anställde och beräkna om. ' +
        'Gäller intyget all tid som lönen avser, slå på Inte underlag för arbetsgivaravgifter i Avancerat läge.',
      en:
        `The A1 certificate does not cover all the time the pay is for, so the whole pay is calculated with employer contributions, for the covered days too: ${names.replaceAll(' till ', ' to ')}. ` +
        'Late hours, additions and vacation compensation can be for time before the month. If the dates are wrong, change them on the employee and calculate again. ' +
        'If the certificate covers all the time the pay is for, turn on Not subject to employer contributions in Advanced mode.',
    })
  }
  if (foreignInsuranceDroppedByCorrection.length > 0) {
    const names = foreignInsuranceDroppedByCorrection.join(', ')
    pushBilingual({
      sv:
        `Månaden som rättas beräknades utan arbetsgivaravgifter på grund av ett A1-intyg, och rättelsen räknar den med arbetsgivaravgifter: ${names}. ` +
        'Rättelsen läser A1-intyget på den anställde som det är i dag. Gällde det hela månaden som rättas, ändra datumen och beräkna om.',
      en:
        `The month being corrected was calculated without employer contributions because of an A1 certificate, and the correction counts it with employer contributions: ${names}. ` +
        'The correction reads the A1 certificate on the employee as it is today. If it covered the whole month being corrected, change the dates and calculate again.',
    })
  }
  if (foreignInsuranceAddedByCorrection.length > 0) {
    const names = foreignInsuranceAddedByCorrection.join(', ')
    pushBilingual({
      sv:
        `Månaden som rättas beräknades med arbetsgivaravgifter, och rättelsen räknar den utan, eftersom A1-intyget täcker månaden: ${names}. ` +
        'Rättelsen läser A1-intyget på den anställde som det är i dag. Gällde det inte månaden som rättas, ändra datumen och beräkna om.',
      en:
        `The month being corrected was calculated with employer contributions, and the correction counts it without them, because the A1 certificate covers the month: ${names}. ` +
        'The correction reads the A1 certificate on the employee as it is today. If it did not cover the month being corrected, change the dates and calculate again.',
    })
  }

  if (netRepayments.length > 0) {
    warnings.push(
      `Ett nettolöneavdrag med positivt belopp betalas ut till den anställda som en återbetalning: ${netRepayments.join(', ')}. ` +
        'Ska beloppet dras från lönen, ange det som negativt.',
    )
  }

  if (vacationDaysPayEmployees.length > 0) {
    warnings.push(
      `Semesterlön för uttagna semesterdagar har räknats fram för ${vacationDaysPayEmployees.join(', ')} ` +
        '(semestertillägg, semesterlön eller semesterlöneavdrag enligt semesterregeln). En semesterrad med eget belopp räknas inte om; ' +
        'ta bort en annan manuellt inlagd rad för samma ersättning så att den inte betalas två gånger.',
    )
  }

  for (const warning of calendarVacationWarnings(calendarVacationNotes)) pushBilingual(warning)

  opLog.info('salary calculation complete', {
    requestId,
    salaryRunId: id,
    warningCount: warnings.length,
    taxTableSource,
  })

  return {
    ok: true,
    run: updatedRun as Record<string, unknown>,
    warnings,
    warningsEn: warnings.map((text, index) => englishAt.get(index) ?? text),
  }
}

/**
 * Roster columns the code writes that a database a migration behind may not
 * have yet: the code can reach production before the migration that adds
 * them (the migration job does not wait for the deploy).
 */
const RECENT_ROSTER_COLUMNS: readonly string[] = ['hours_worked_from_calendar', 'priced_hourly_rate', 'priced_employment_degree']

/**
 * Step 9e's write of one roster row, held to the row as the calculation read
 * it: the update matches only while the row's updated_at is still `readAt`,
 * and, given the save's token, only while that save still holds the run.
 * No row back means the row was cleared, edited or removed since the read.
 *
 * While PostgREST does not know one of the RECENT_ROSTER_COLUMNS, the row is
 * written without the one it names, as before it existed, and a column it
 * does know is still written; a write that fails that way wrote nothing.
 */
export async function writeRosterRowAsRead(
  supabase: SupabaseClient,
  companyId: string,
  write: { id: string; readAt: string; columns: Record<string, unknown> },
  saveToken?: string,
) {
  const attempt = (columns: Record<string, unknown>) => {
    const update = supabase.from('salary_run_employees').update(columns)
    return (saveToken ? heldToSave(update, saveToken) : update)
      .eq('id', write.id)
      .eq('company_id', companyId)
      .eq('updated_at', write.readAt)
      .select('id')
      .maybeSingle()
  }
  let columns = write.columns
  let saved = await attempt(columns)
  while (isMissingColumnError(saved.error)) {
    const message = String((saved.error as { message?: unknown } | null)?.message ?? '')
    const present = RECENT_ROSTER_COLUMNS.filter((column) => column in columns)
    if (present.length === 0) break
    // The one the error names, else every recent column still in the write.
    const named = present.filter((column) => new RegExp(`\\b${column}\\b`).test(message))
    const unknown = named.length > 0 ? named : present
    columns = Object.fromEntries(Object.entries(columns).filter(([column]) => !unknown.includes(column)))
    saved = await attempt(columns)
  }
  return saved
}

/**
 * The hours on an hourly payslip whose lines are given: the quantities on its
 * Timlön rows (lib/salary/external-pay-lines.ts). null when no such row
 * carries a quantity, so the stored hours stay.
 */
function givenBaseHours(rows: Array<Record<string, unknown>>): number | null {
  const quantities = rows
    .filter((li) => li.item_type === 'hourly_salary' && typeof li.quantity === 'number')
    .map((li) => li.quantity as number)
  if (quantities.length === 0) return null
  return quantities.reduce((sum, q) => roundOre(sum + q), 0)
}
