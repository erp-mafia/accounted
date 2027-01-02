import type { PayrollConfig } from './payroll-config'
import type { TaxTableRate } from './tax-tables'
import { lookupTaxAmount, calculateJamkningTax, calculateSidoinkomstTax } from './tax-tables'
import { calculateAgeAtYearStart, decryptPersonnummer } from './personnummer'
import { avgiftAgeTier } from './avgift-tier'
import { TAX_FREE_REIMBURSEMENT_TYPES } from './account-mapping'
import { resolveVacationPayRate } from './vacation-pay-rate'
import { sammaloneVariablePay, settledWithSalary, variableVacationPaidWithSalary } from './variable-vacation-pay'
import { multiplyDivideOre, multiplyOre, roundOre, truncateToWholeKronor } from '@/lib/money'
import type { SalaryCalculationPolicy } from './calculation-policy'
import { groupOneOffBasesByRate, oneOffTaxForGroup, splitTaxableIncome, validateOneOffTaxLine } from './one-off-tax'
import { isBenefitItemType, resolveTaxableBenefits } from './benefit-payments'
import { degreeAdjustedMonthlySalary } from './work-schedule'
import { isVaxaStodRefundMonth, VAXA_STOD_CONFIGURED_CAP_FROM, VAXA_STOD_REFUND_STEP_LABEL } from './vaxa-stod'
import { computeExtraTax, type StatutoryTaxBranch } from './extra-tax'
import { FOREIGN_SOCIAL_INSURANCE_CATEGORY } from './foreign-social-insurance'
import { isNoUnderlagCategory } from './no-underlag-category'
import { SPORTS_COMPENSATION_CATEGORY } from './sports-compensation'
import type { SalaryLineItemType } from '@/types'
import { isBaseSalaryDisplayLine, lineTypesWithRole } from './line-item-roles'

// ============================================================
// Types
// ============================================================

export interface SalaryCalculationInput {
  /** Employee data */
  employmentType: 'employee' | 'company_owner' | 'board_member'
  salaryType: 'monthly' | 'hourly'
  monthlySalary: number
  hourlyRate?: number
  hoursWorked?: number
  employmentDegree: number // 1-100

  /** Tax */
  taxTableNumber: number | null
  taxColumn: number
  isSidoinkomst: boolean
  jamkningPercentage: number | null
  jamkningValidFrom: string | null
  jamkningValidTo: string | null
  fSkattStatus: string
  /**
   * Idrottsersättning below the year's limit (lib/salary/sports-compensation.ts):
   * no skatteavdrag and no avgiftsunderlag. Read after F-skatt, which has its
   * own rules. Omitted = false.
   */
  sportsCompensation?: boolean
  /**
   * An A1 certificate from another country covers every day the pay is for
   * (lib/salary/foreign-social-insurance.ts): no avgiftsunderlag, ordinary
   * skatteavdrag. Read after F-skatt and idrottsersättning. Omitted = false.
   */
  foreignSocialInsurance?: boolean
  /**
   * Förhöjt skatteavdrag the employee asked for (lib/salary/extra-tax.ts):
   * whole kronor per run, or a requested total percentage of the taxable
   * income. At most one is set. Omitted = none.
   */
  extraTaxAmount?: number | null
  extraTaxPercentage?: number | null

  /** Age (from personnummer) */
  personnummer: string // encrypted, will be decrypted for age calc
  paymentDate: string

  /** Vacation */
  vacationRule: 'procentregeln' | 'sammaloneregeln' | 'none' | 'semesterersattning'
  vacationDaysPerYear: number
  semestertillaggRate: number
  /** Kollektivavtal semesterlön rate as a fraction (0.135 = 13.5 %), or
   *  null/undefined for the statutory 12 % (14.4 % at 30 days). Read under
   *  procentregeln and semesterersättning, and under sammalöneregeln for the
   *  rörliga lönedelar only (lib/salary/vacation-pay-rate). */
  vacationPayRate?: number | null
  /**
   * Hourly pay only: the hours of semesterlönegrundande frånvaro in the
   * period (sick days, VAB and parental leave within the cap), from
   * derive-absence-line-items. The procentregeln and semesterersättning base
   * adds timlön × these hours, the income the employee would have had
   * (Semesterlagen 16 b § tredje stycket). Omitted = none. A monthly salary
   * already holds that pay, so the field is ignored for monthly pay.
   */
  qualifyingAbsenceHours?: number
  /** Work-schedule daily-rate divisor (arbetsschema-lite). Defaults to the
   *  legacy 21 (5-day week); callers with a part-time schedule pass
   *  dailyDivisor(workdays_per_week) from lib/salary/work-schedule. Feeds the
   *  daily-rate absence paths only. Deliberately NOT the sammalöneregeln
   *  accrual: semestertillägg is a share of the monthly salary per vacation
   *  day and does not vary with workdays per week. */
  dailyDivisor?: number

  /** Växa-stöd window: never lowers the avgifter, only notes the refund (lib/salary/vaxa-stod.ts). */
  vaxaStodEligible: boolean
  vaxaStodStart: string | null
  vaxaStodEnd: string | null

  /**
   * The month gives FoU-avdrag (lib/salary/rd-month-answers.ts). Changes no
   * figure here: the avdrag is taken off the run's avgifter (rd-deduction.ts).
   * It lowers the växa-stöd refund, so that notice then states no amount.
   */
  rdDeduction?: boolean

  /** Line items */
  lineItems: CalculationLineItem[]

  /**
   * The payslip's pay lines come finished from another system
   * (lib/salary/external-pay-lines.ts). Step 1 is then the sum of the rows of
   * the employee's own base type (Grundlön, or Timlön for hourly pay) instead
   * of the monthly salary or timlön × hours, and Step 4b pays no
   * semesterersättning of its own: a semesterersättning the employee is owed
   * is a row among the lines. Omitted = false, the calculation as before.
   */
  payLinesAsGiven?: boolean

  /**
   * Öresavrundning (company_settings.salary_net_rounding): round the net
   * payout UP to the nearest whole krona. Never down: rounding down would
   * underpay wages. The 0-99 öre difference is returned as netRounding and
   * booked on 3740 Öres- och kronutjämning via a derived line item. Gross
   * salary, tax and avgifter are unaffected.
   */
  roundNetToWholeKrona?: boolean

  /**
   * Company calculation conventions (lib/salary/calculation-policy.ts).
   * Omitted = every default, which is the historical engine behaviour. Read
   * here for partial_month, net_rounding and one_off_tax_rounding; the
   * absence conventions are consumed by derive-absence-line-items.
   */
  calculationPolicy?: SalaryCalculationPolicy

  /**
   * Pay period bounds (YYYY-MM-DD). Together with employmentStart/employmentEnd
   * they drive partial-month proration: an employee hired mid-period or
   * terminated mid-period receives only the workday-fraction of base salary.
   * When omitted, proration is skipped (ratio = 1).
   */
  periodStart?: string
  periodEnd?: string
  employmentStart?: string
  employmentEnd?: string | null
}

/**
 * Line types summed into gross pay as additions (Step 2) when taxable and
 * not a gross or net deduction (line-item-roles.ts: 'addition', plus the
 * Grundlön/Timlön type that is not the payslip's own, whose own row
 * calculateSalary drops before any step). Exported so the payslip line
 * commands can tell which lines the avgiftsunderlag always includes.
 * Traktamente and milersättning above Skatteverket's schablon are taxed as
 * salary with full arbetsgivaravgifter (travel-expenses.md); left out, they
 * reached neither gross, tax nor payout, and the booking took them off the
 * base salary debit.
 */
export const ADDITION_ITEM_TYPES: readonly SalaryLineItemType[] = lineTypesWithRole('addition', 'base_salary')

/** Row types Step 3 consumes as signed absence; Step 4 must never see them again. */
const ABSENCE_ITEM_TYPES: ReadonlySet<string> = new Set(lineTypesWithRole('absence'))

export interface CalculationLineItem {
  itemType: SalaryLineItemType
  amount: number
  isTaxable: boolean
  isAvgiftBasis: boolean
  isVacationBasis: boolean
  isGrossDeduction: boolean
  isNetDeduction: boolean
  /**
   * Engångsskatt percentage (lib/salary/one-off-tax.ts): the line is taxed
   * at this flat rate instead of through the monthly table. null/undefined =
   * regular taxation. Only meaningful on positive taxable additions.
   */
  oneOffTaxPercent?: number | null
  /** On a net_deduction_benefit_payment row: the benefit it pays for (benefit-payments.ts). */
  benefitType?: string | null
  /**
   * On a manual semesterersättning row: semesterlön for rörliga lönedelar
   * paid with this salary under a central kollektivavtal
   * (variable-vacation-pay.ts). Under sammalöneregeln it lowers Step 9's
   * accrual of the variable part. Omitted = false.
   */
  settlesVariableVacationPay?: boolean
}

export interface CalculationStep {
  label: string
  formula: string
  input: Record<string, number | string>
  /** Numeric result for the step. `null` for context-only rows (e.g. avgiftskategori) that describe a rule, not a calculation. */
  output: number | null
}

export interface SalaryCalculationResult {
  grossSalary: number
  grossDeductions: number
  /**
   * The TAXABLE förmånsvärde: benefit rows less what the employee paid for the
   * benefit via nettolöneavdrag, never below zero. Stored as
   * salary_run_employees.benefit_values, so taxableIncome = grossSalary +
   * benefitValues holds. The value before payment is the benefit rows.
   */
  benefitValues: number
  taxableIncome: number
  /** Total preliminary tax, the extra included: what 2710 and AGI field 001 carry. */
  taxWithheld: number
  /** The part of taxWithheld that is the requested förhöjt skatteavdrag. */
  extraTaxWithheld: number
  netDeductions: number
  /**
   * Kostnadsersättning paid out with the salary (utlägg, skattefritt
   * traktamente, skattefri milersättning). Inside netSalary, outside
   * grossSalary, taxableIncome and avgifterBasis.
   */
  taxFreeReimbursements: number
  netSalary: number
  /** Öre added to reach a whole-krona net payout (0 when rounding is off or the net is already whole). */
  netRounding: number
  avgifterRate: number
  avgifterAmount: number
  avgifterBasis: number
  avgifterCategory: AvgifterCalculation['category']
  vacationAccrual: number
  vacationAccrualAvgifter: number
  /** Semesterersättning paid out directly (vacation_rule = 'semesterersattning'). 0 otherwise. */
  vacationCompensation: number
  totalEmployerCost: number
  /** Växa-stöd refund to apply for on this payment, null outside a växa-stöd month. */
  vaxaStodRefund: VaxaStodRefund | null
  /**
   * True when the personnummer could not be decrypted, so the age that
   * decides the avgift rate is unknown: the avgifter figures are the standard
   * rate's placeholder, not this employee's. Not a calculation; the caller
   * must not record it as one (run-calculation.ts).
   */
  personnummerUnreadable: boolean
  steps: CalculationStep[]
}

/**
 * Information only (lib/salary/vaxa-stod.ts): nothing in the calculation, the
 * booking or the AGI depends on it. amount is null when the refund cannot be
 * stated reliably from the payslip.
 */
export interface VaxaStodRefund {
  amount: number | null
}

export interface AvgifterCalculation {
  rate: number
  amount: number
  basis: number
  // Never 'vaxa_stod': växa-stöd is a refund, not a sats (lib/salary/vaxa-stod.ts).
  // Rows stored before that keep the value in salary_run_employees.avgifter_category.
  category:
    | 'standard'
    | 'reduced_65plus'
    | 'youth'
    | 'exempt'
    | typeof SPORTS_COMPENSATION_CATEGORY
    | typeof FOREIGN_SOCIAL_INSURANCE_CATEGORY
  /** The personnummer could not be decrypted: rate and category are a placeholder (SalaryCalculationResult). */
  personnummerUnreadable?: true
  steps: CalculationStep[]
}

// ============================================================
// Rounding / formatting helpers
// ============================================================

function r(x: number): number {
  return roundOre(x)
}

/** A day or hour count shown with two decimals: a quantity, not money, so it stays off the öre helpers. */
function roundQuantity(x: number): number {
  return Math.round(x * 100) / 100
}

/**
 * Sum vacation-basis line items that ADD to base salary (overtime, bonus,
 * extra hours at timlön, etc). The payslip's own Grundlön/Timlön row is not
 * here: calculateSalary drops it before any step, because it mirrors the
 * engine's own baseSalary and would double the vacation basis. Excludes
 * semesterersattning: semesterlön is not semesterlönegrundande (SemL 16 §),
 * so a manually entered semesterersättning payout must neither accrue
 * vacation pay nor earn semesterersättning on itself.
 */
function vacationBasisAdditions(lineItems: CalculationLineItem[]): number {
  return lineItems
    .filter(li => li.isVacationBasis)
    .filter(li => li.itemType !== 'semesterersattning')
    .reduce((sum, li) => sum + li.amount, 0)
}

/**
 * Semesterlönegrundande frånvaro for hourly pay (Semesterlagen 16 b § tredje
 * stycket): for each day of absence that 17-17 b §§ make
 * semesterlönegrundande the base gets the income the employee would have had
 * working, here timlön × the hours they would have worked. The sick pay for
 * those days is not in the base (its row is not vacation basis). null when
 * there is nothing to add, which leaves the base and the breakdown exactly as
 * they were. Monthly pay never gets a step: the deduction rows of qualifying
 * absence stay out of the base, so the monthly salary is the income the
 * employee would have had.
 */
function absenceVacationBasisStep(input: SalaryCalculationInput): CalculationStep | null {
  if (input.salaryType !== 'hourly') return null
  const hours = input.qualifyingAbsenceHours ?? 0
  const rate = input.hourlyRate || 0
  const amount = multiplyOre(rate, hours)
  if (!(amount > 0)) return null
  return {
    label: 'Semesterlönegrundande frånvaro (Semesterlagen 16 b §)',
    formula: 'timlön × timmar den anställda skulle ha arbetat (sjukdom, VAB och föräldraledighet inom taket)',
    input: { hourly_rate: rate, hours },
    output: amount,
  }
}

/**
 * Format a rate (0.2081) as a Swedish percentage string ("20,81 %").
 * Strips trailing zeros, uses Swedish comma as decimal separator, and rounds
 * to avoid JS floating-point noise like "20.810000000000002".
 */
function fmtPct(decimal: number, decimals = 2): string {
  const pct = decimal * 100
  const rounded = Math.round(pct * 10 ** decimals) / 10 ** decimals
  const str = rounded
    .toFixed(decimals)
    .replace(/\.?0+$/, '')
    .replace('.', ',')
  return `${str} %`
}

/**
 * Format an integer amount with Swedish thousand-separators and "kr" suffix,
 * for embedding inside formula descriptions ("25 000 kr").
 */
function fmtKr(amount: number): string {
  return `${Math.round(amount).toLocaleString('sv-SE')} kr`
}

// ============================================================
// Partial-month proration
// ============================================================

const DAY_MS = 24 * 60 * 60 * 1000

function parseIsoDateUtc(s: string): Date {
  return new Date(`${s}T00:00:00Z`)
}

function maxDate(a: string, b: string): string {
  return a >= b ? a : b
}

function minDate(a: string, b: string): string {
  return a <= b ? a : b
}

/**
 * Count Mon-Fri days inclusive between start and end (YYYY-MM-DD). Returns 0
 * when start > end. Swedish bank holidays are NOT excluded: the engine uses
 * the same 21-workday convention used elsewhere (monthlySalary / 21), so a
 * variable workday count that excluded holidays would diverge from the
 * baseline daily rate convention.
 */
function countWorkdaysInclusive(start: string, end: string): number {
  if (start > end) return 0
  const startMs = parseIsoDateUtc(start).getTime()
  const endMs = parseIsoDateUtc(end).getTime()
  const totalDays = Math.round((endMs - startMs) / DAY_MS) + 1
  let workdays = 0
  for (let i = 0; i < totalDays; i++) {
    const d = new Date(startMs + i * DAY_MS)
    const dow = d.getUTCDay() // 0 = Sun, 6 = Sat
    if (dow >= 1 && dow <= 5) workdays += 1
  }
  return workdays
}

/**
 * Fraction of the pay period the employee was actually employed, measured in
 * Mon-Fri workdays. Returns 1 when the employee was employed for the full
 * period (or when employment dates / period bounds are missing). Returns 0
 * when the employee was not employed at all during the period.
 *
 * This is the standard Swedish payroll convention for partial-month proration:
 * an employee hired 2026-05-15 gets workdays-in-(May 15-31) / workdays-in-May.
 * Hourly employees are not prorated here: they are paid for actually-worked
 * hours, so the calling code passes salaryType='monthly' to gate this.
 */
export function prorateBaseSalaryForPeriod(
  employmentStart: string | undefined,
  employmentEnd: string | null | undefined,
  periodStart: string | undefined,
  periodEnd: string | undefined,
): number {
  const { employed, total } = employedWorkdays(employmentStart, employmentEnd, periodStart, periodEnd)
  return employed / total
}

/**
 * The share prorateBaseSalaryForPeriod returns, as the two whole workday
 * counts it divides, so a base can be priced as base × employed ÷ total on
 * the exact decimals: the float quotient (3/22 is 0.13636363636363635, below
 * the true ratio) can put an exact half öre on the wrong side.
 */
function employedWorkdays(
  employmentStart: string | undefined,
  employmentEnd: string | null | undefined,
  periodStart: string | undefined,
  periodEnd: string | undefined,
): { employed: number; total: number } {
  const whole = { employed: 1, total: 1 }
  if (!periodStart || !periodEnd) return whole
  if (!employmentStart) return whole
  const effectiveStart = maxDate(employmentStart, periodStart)
  const effectiveEnd = employmentEnd ? minDate(employmentEnd, periodEnd) : periodEnd
  if (effectiveStart > effectiveEnd) return { employed: 0, total: 1 }
  // Fast path: employment fully covers the period.
  if (employmentStart <= periodStart && (!employmentEnd || employmentEnd >= periodEnd)) {
    return whole
  }
  const overlap = countWorkdaysInclusive(effectiveStart, effectiveEnd)
  const total = countWorkdaysInclusive(periodStart, periodEnd)
  if (total === 0) return whole
  return { employed: Math.max(0, Math.min(overlap, total)), total }
}

type MonthlyBaseInput = Pick<
  SalaryCalculationInput,
  'monthlySalary' | 'employmentDegree' | 'employmentStart' | 'employmentEnd' | 'periodStart' | 'periodEnd' | 'calculationPolicy'
>

interface MonthlyBaseResult {
  baseSalary: number
  /** True when the employment did not cover the whole period and the base was scaled. */
  prorated: boolean
  /** Share of the period paid (0-1), for the breakdown step. */
  ratio: number
  /** Calendar days paid, only under partial_month = annual_calendar_days. */
  calendarDays?: number
}

/**
 * Degree-adjusted monthly base for the period, prorated for an employment
 * that starts or ends inside it under the company's partial_month convention
 * (lib/salary/calculation-policy.ts).
 *
 *   workdays (default)     : base × (workdays employed / workdays in period),
 *                            exactly the historical proration.
 *   annual_calendar_days   : round(base × 12 / 365) × calendar days employed,
 *                            365 also in a leap year; a full month pays the
 *                            full base.
 */
function prorateMonthlyBase(input: MonthlyBaseInput): MonthlyBaseResult {
  const full = degreeAdjustedMonthlySalary(input.monthlySalary, input.employmentDegree)
  const { periodStart, periodEnd, employmentStart, employmentEnd } = input
  if (input.calculationPolicy?.partial_month !== 'annual_calendar_days') {
    const { employed, total } = employedWorkdays(employmentStart, employmentEnd, periodStart, periodEnd)
    const ratio = employed / total
    const prorated = ratio < 1 && !!periodStart && !!periodEnd
    return { baseSalary: prorated ? multiplyDivideOre(full, employed, total) : full, prorated, ratio }
  }
  if (!periodStart || !periodEnd || !employmentStart) return { baseSalary: full, prorated: false, ratio: 1 }
  const start = maxDate(employmentStart, periodStart)
  const end = employmentEnd ? minDate(employmentEnd, periodEnd) : periodEnd
  if (start > end) return { baseSalary: 0, prorated: true, ratio: 0, calendarDays: 0 }
  if (start === periodStart && end === periodEnd) return { baseSalary: full, prorated: false, ratio: 1 }
  const days = Math.round((parseIsoDateUtc(end).getTime() - parseIsoDateUtc(start).getTime()) / DAY_MS) + 1
  const periodDays = Math.round((parseIsoDateUtc(periodEnd).getTime() - parseIsoDateUtc(periodStart).getTime()) / DAY_MS) + 1
  return {
    baseSalary: multiplyOre(multiplyDivideOre(full, 12, 365), days),
    prorated: true,
    ratio: days / periodDays,
    calendarDays: days,
  }
}

/**
 * The base-salary amount for a monthly employee in a period. Shared by the
 * calculation (Step 1) and by run-calculation's refresh of the displayed
 * 'Grundlön' payslip row, so the row and the engine can never disagree on a
 * partial month.
 */
export function monthlyBaseSalary(input: MonthlyBaseInput): number {
  return prorateMonthlyBase(input).baseSalary
}

// ============================================================
// Main calculation
// ============================================================

/**
 * Calculate salary for one employee in a salary run.
 * Follows the legally mandated processing order:
 *   1. Base salary
 *   2. Add additions (overtime, bonus, etc.)
 *   3. Subtract absence deductions
 *   4. Apply bruttolöneavdrag (MUST be before tax)
 *   5. Add förmånsvärden to tax base, reduced by what the employee paid for
 *      the benefit via nettolöneavdrag (never below zero)
 *   6. Tax withholding
 *   7. Net salary
 *   8. Employer contributions (avgifter)
 *   9. Vacation accrual
 *  10. Avgifter on vacation accrual
 */
export function calculateSalary(
  given: SalaryCalculationInput,
  config: PayrollConfig,
  taxRates: TaxTableRate[]
): SalaryCalculationResult {
  // The payslip's own Grundlön or Timlön row shows Step 1 and is never an
  // input: Step 1 prices the base from the pay type. A base-salary row of the
  // other type is pay on top (extra hours at timlön on a monthly payslip) and
  // stays, a Step 2 addition (line-item-roles.ts, crm#1331). When the lines
  // are given (payLinesAsGiven), those rows ARE Step 1: their sum is the base.
  const ownBaseLines = given.lineItems.filter(li => isBaseSalaryDisplayLine(li.itemType, [given.salaryType]))
  const input: SalaryCalculationInput = {
    ...given,
    lineItems: given.lineItems.filter(li => !isBaseSalaryDisplayLine(li.itemType, [given.salaryType])),
  }
  const steps: CalculationStep[] = []

  // ─── Step 1: Base salary ───
  let baseSalary: number
  if (input.payLinesAsGiven) {
    baseSalary = roundOre(ownBaseLines.reduce((sum, li) => sum + li.amount, 0))
    steps.push({
      label: input.salaryType === 'monthly' ? 'Grundlön (lönerader)' : 'Grundlön (timavlönad, lönerader)',
      formula: input.salaryType === 'monthly' ? 'summa rader Grundlön' : 'summa rader Timlön',
      input: { count: ownBaseLines.length },
      output: baseSalary,
    })
  } else if (input.salaryType === 'monthly') {
    const degreeAdjusted = degreeAdjustedMonthlySalary(input.monthlySalary, input.employmentDegree)
    const proration = prorateMonthlyBase(input)
    if (proration.prorated && input.periodStart && input.periodEnd) {
      baseSalary = proration.baseSalary
      const overlapStart = input.employmentStart && input.employmentStart > input.periodStart
        ? input.employmentStart
        : input.periodStart
      const overlapEnd = input.employmentEnd && input.employmentEnd < input.periodEnd
        ? input.employmentEnd
        : input.periodEnd
      const calendarDays = input.calculationPolicy?.partial_month === 'annual_calendar_days'
      steps.push({
        label: 'Grundlön (proportionerad anställningsperiod)',
        formula: calendarDays
          ? 'avrundad (månadslön × sysselsättningsgrad / 100 × 12 / 365) × kalenderdagar i anställning'
          : 'månadslön × (sysselsättningsgrad / 100) × (arbetsdagar i anställning / arbetsdagar i period)',
        input: {
          monthly_salary: input.monthlySalary,
          employment_degree: input.employmentDegree,
          degree_adjusted: degreeAdjusted,
          overlap_start: overlapStart,
          overlap_end: overlapEnd,
          proration_ratio: Math.round(proration.ratio * 10000) / 10000,
          ...(calendarDays ? { calendar_days: proration.calendarDays ?? 0 } : {}),
        },
        output: baseSalary,
      })
    } else {
      baseSalary = degreeAdjusted
      steps.push({
        label: 'Grundlön',
        formula: 'månadslön × (sysselsättningsgrad / 100)',
        input: { monthly_salary: input.monthlySalary, employment_degree: input.employmentDegree },
        output: baseSalary,
      })
    }
  } else {
    const hours = input.hoursWorked || 0
    const rate = input.hourlyRate || 0
    baseSalary = multiplyOre(rate, hours)
    steps.push({
      label: 'Grundlön (timavlönad)',
      formula: 'timlön × arbetade timmar',
      input: { hourly_rate: rate, hours_worked: hours },
      output: baseSalary,
    })
  }

  // ─── Step 2: Add additions ───
  // OB-tillägg + tiered overtime are treated as additions to gross salary on
  // top of the base salary. They were already computed in cash terms by the
  // shift-premium engine before the calc engine ran, so we just sum them in.
  //
  // 'other', 'correction' and a manually entered 'semesterersattning' are
  // signed taxable cash rows too (a retroactive correction can be negative),
  // so they are summed with their sign. Rows flagged as gross or net
  // deductions belong to Steps 4 and 7 and rows that are not taxable are
  // not wages; neither is an addition. The engine-derived semesterersättning
  // row never reaches this list (run-calculation filters it by provenance).
  // Neither does the payslip's own Grundlön/Timlön row (dropped above); a
  // Timlön row on a monthly payslip is extra hours and is summed here.
  const additions = input.lineItems.filter(
    li => ADDITION_ITEM_TYPES.includes(li.itemType) && li.isTaxable && !li.isGrossDeduction && !li.isNetDeduction
  )
  const totalAdditions = r(additions.reduce((sum, li) => sum + li.amount, 0))
  if (totalAdditions !== 0) {
    steps.push({
      label: 'Tillägg (övertid, OB, bonus, provision)',
      formula: 'summa tillägg',
      input: { count: additions.length },
      output: totalAdditions,
    })
  }

  // ─── Step 3: Subtract absence deductions ───
  const absenceItems = input.lineItems.filter(li => ABSENCE_ITEM_TYPES.has(li.itemType))
  const totalAbsence = r(absenceItems.reduce((sum, li) => sum + li.amount, 0))
  if (totalAbsence !== 0) {
    steps.push({
      label: 'Frånvaro (sjuk, VAB, semester, föräldraledig)',
      formula: 'summa frånvaroposter',
      input: { count: absenceItems.length },
      output: totalAbsence,
    })
  }

  // ─── Step 4: Bruttolöneavdrag (MUST be before tax) ───
  // Absence rows are signed and already consumed in Step 3. The derived
  // sick/VAB/parental rows also carry is_gross_deduction (it drives the
  // booking split), so they must be excluded here or the same day is
  // deducted twice: 31 500 kr with one VAB day gave 28 500 instead of 30 000.
  // Signed, as the booking reads the row (line-item-roles.ts payslipLineSign):
  // an absolute value turned a positive row into a deduction.
  const grossDeductionItems = input.lineItems.filter(
    li => li.isGrossDeduction && !ABSENCE_ITEM_TYPES.has(li.itemType),
  )
  const totalGrossDeductions = r(0 - grossDeductionItems.reduce((sum, li) => sum + li.amount, 0))
  if (totalGrossDeductions !== 0) {
    steps.push({
      label: 'Bruttolöneavdrag',
      formula: 'summa bruttoavdrag',
      input: { count: grossDeductionItems.length },
      output: -totalGrossDeductions,
    })
  }

  // ─── Step 4b: Semesterersättning (paid out directly per cycle) ───
  // When vacation_rule = 'semesterersattning' the employer pays 12% (or 14.4%
  // for 30+ days, or the kollektivavtal rate) on top of each paycheck instead
  // of accruing semesterlöneskuld. It's part of bruttolön and counts for both
  // tax and avgifter basis.
  // Hourly pay's semesterlönegrundande frånvaro, added to the base under both
  // rules that pay a percentage of it (Step 4b and Step 9).
  const absenceBasisStep = absenceVacationBasisStep(input)
  const absenceBasis = absenceBasisStep?.output ?? 0
  let vacationCompensation = 0
  // Given lines carry the semesterersättning the employee is owed as a row of
  // their own (a Step 2 addition): paying it here too would pay it twice.
  if (input.vacationRule === 'semesterersattning' && !input.payLinesAsGiven) {
    const rate = resolveVacationPayRate(input.vacationDaysPerYear, input.vacationPayRate)
    if (absenceBasisStep) steps.push(absenceBasisStep)
    const compensationBasis = r(baseSalary + vacationBasisAdditions(input.lineItems) + absenceBasis)
    vacationCompensation = multiplyOre(compensationBasis, rate)
    steps.push({
      label: `Semesterersättning (${fmtPct(rate)})`,
      formula: `semesterunderlag × ${fmtPct(rate)} (betalas ut, ingen avsättning)`,
      input: { compensation_basis: compensationBasis, rate },
      output: vacationCompensation,
    })
  }

  // Gross salary = base + additions + absence (may be negative for deductions) + semesterersättning - gross deductions
  const grossSalary = r(baseSalary + totalAdditions + totalAbsence + vacationCompensation - totalGrossDeductions)
  steps.push({
    label: 'Bruttolön',
    formula: vacationCompensation > 0
      ? 'grundlön + tillägg + frånvaro + semesterersättning − bruttoavdrag'
      : 'grundlön + tillägg + frånvaro − bruttoavdrag',
    input: { base: baseSalary, additions: totalAdditions, absence: totalAbsence, vacation_compensation: vacationCompensation, gross_deductions: totalGrossDeductions },
    output: grossSalary,
  })

  // ─── Step 5: Add förmånsvärden to tax base ───
  // The förmånsvärde that enters the tax base and the avgifter basis is the
  // value AFTER what the employee paid for the benefit (deductions-
  // lonevaxling.md: "Calculate förmånsvärden (reduced by nettolöneavdrag if
  // applicable)"). The payment itself still leaves net pay in Step 7. The
  // definition is shared with the AGI and KU (lib/salary/benefit-payments.ts).
  // run-calculation refuses the ambiguous payslip by name before it gets
  // here; the throw is the engine's own guard.
  const benefitResolution = resolveTaxableBenefits(input.lineItems)
  if (!benefitResolution.ok) throw new Error(benefitResolution.error)
  const benefits = benefitResolution.benefits
  const benefitItems = input.lineItems.filter(li => isBenefitItemType(li.itemType))
  const totalBenefits = benefits.taxableTotal
  if (benefits.grossTotal > 0) {
    steps.push({
      label: 'Förmånsvärden',
      formula: 'summa förmåner',
      input: { count: benefitItems.length },
      output: benefits.grossTotal,
    })
  }
  if (benefits.reduction > 0) {
    steps.push({
      label: 'Förmånsvärde efter den anställdas betalning',
      formula: 'förmånsvärde − betalning via nettolöneavdrag (lägst 0)',
      input: { benefit_values: benefits.grossTotal, employee_payment: benefits.paid, reduction: benefits.reduction },
      output: totalBenefits,
    })
  }

  const taxableIncome = r(grossSalary + totalBenefits)
  steps.push({
    label: 'Skattegrundande inkomst',
    formula: 'bruttolön + förmåner',
    input: { gross_salary: grossSalary, benefit_values: totalBenefits },
    output: taxableIncome,
  })

  // ─── Step 6: Tax withholding ───
  // Engångsskatt (lib/salary/one-off-tax.ts): lines with one_off_tax_percent
  // leave the monthly table and are taxed at their verified flat rate,
  // grouped per rate before the öre are dropped. A jämkning decision, the
  // flat 30 % paths and F-skatt govern the whole payslip and ignore the
  // split. The lines were validated at create/update and before the run;
  // the throw here is the engine's own guard.
  for (const line of input.lineItems) {
    const oneOffError = validateOneOffTaxLine({
      one_off_tax_percent: line.oneOffTaxPercent,
      item_type: line.itemType,
      amount: line.amount,
      is_taxable: line.isTaxable,
      is_gross_deduction: line.isGrossDeduction,
      is_net_deduction: line.isNetDeduction,
    })
    if (oneOffError) throw new Error(oneOffError)
  }
  const oneOffBases = groupOneOffBasesByRate(input.lineItems)

  let taxWithheld: number
  let taxBranch: StatutoryTaxBranch
  const paymentYear = parseInt(input.paymentDate.split('-')[0])

  if (input.fSkattStatus === 'f_skatt') {
    // F-skatt holder: no withholding
    taxBranch = 'f_skatt'
    taxWithheld = 0
    steps.push({
      label: 'Skatteavdrag (F-skatt)',
      formula: 'F-skattsedel: inget skatteavdrag görs',
      input: {},
      output: 0,
    })
  } else if (input.sportsCompensation) {
    // Idrottsersättning below the year's limit: no withholding
    taxBranch = 'sports_compensation'
    taxWithheld = 0
    steps.push({
      label: 'Skatteavdrag (idrottsersättning)',
      formula: 'idrottsersättning: inget skatteavdrag görs',
      input: {},
      output: 0,
    })
  } else if (input.fSkattStatus === 'not_verified') {
    // Unverified: flat 30%, whole kronor (SFF 22 kap. 1 §)
    taxBranch = 'not_verified'
    taxWithheld = calculateSidoinkomstTax(taxableIncome)
    steps.push({
      label: 'Skatteavdrag (ej verifierad)',
      formula: 'skattegrundande inkomst × 30 %',
      input: { taxable_income: taxableIncome },
      output: taxWithheld,
    })
  } else if (input.isSidoinkomst) {
    // Sidoinkomst: flat 30%
    taxBranch = 'sidoinkomst'
    taxWithheld = calculateSidoinkomstTax(taxableIncome)
    steps.push({
      label: 'Skatteavdrag (sidoinkomst 30 %)',
      formula: 'skattegrundande inkomst × 30 %',
      input: { taxable_income: taxableIncome },
      output: taxWithheld,
    })
  } else if (input.jamkningPercentage !== null && isJamkningValid(input.jamkningValidFrom, input.jamkningValidTo, input.paymentDate)) {
    // Jämkning
    taxBranch = 'jamkning'
    taxWithheld = calculateJamkningTax(taxableIncome, input.jamkningPercentage)
    steps.push({
      label: `Skatteavdrag (jämkning ${input.jamkningPercentage} %)`,
      formula: `skattegrundande inkomst × ${input.jamkningPercentage} %`,
      input: { taxable_income: taxableIncome, jamkning_percentage: input.jamkningPercentage },
      output: taxWithheld,
    })
  } else if (input.taxTableNumber) {
    // Normal tax table lookup on the regular part of the income; one-off
    // bases are taxed per rate group below. Without a percentage on any line
    // the regular part is the whole taxable income, so the table path is
    // byte-for-byte the historical one (including a negative taxable income).
    // Deductions the regular part cannot absorb come off the engångsbelopp
    // (lib/salary/one-off-tax.ts splitTaxableIncome).
    const split = splitTaxableIncome(taxableIncome, oneOffBases)
    const regularTaxableIncome = split.regular
    const oneOffByRate = split.oneOffByRate
    if (split.reduction > 0) {
      steps.push({
        label: 'Engångsbelopp efter avdrag',
        formula: 'engångsbelopp − den del av avdragen som lönen utan engångsbelopp inte räcker till',
        input: { one_off_amount: split.oneOffAmount, reduction: split.reduction },
        output: r(split.oneOffAmount - split.reduction),
      })
    }
    taxBranch = 'table'
    taxWithheld = lookupTaxAmount(input.taxTableNumber, input.taxColumn, regularTaxableIncome, taxRates)
    steps.push({
      label: `Skatteavdrag (tabell ${input.taxTableNumber}, kolumn ${input.taxColumn})`,
      formula: `skattetabell ${input.taxTableNumber}, kolumn ${input.taxColumn}, inkomst ${fmtKr(regularTaxableIncome)}`,
      input: { table: input.taxTableNumber, column: input.taxColumn, taxable_income: regularTaxableIncome },
      output: taxWithheld,
    })
    const oneOffRounding = input.calculationPolicy?.one_off_tax_rounding ?? 'truncate'
    for (const [rate, basis] of [...oneOffByRate].sort((a, b) => a[0] - b[0])) {
      const tax = oneOffTaxForGroup(basis, rate, oneOffRounding)
      taxWithheld += tax
      steps.push({
        label: `Engångsskatt (${rate} %)`,
        formula: oneOffRounding === 'nearest'
          ? `engångsbelopp × ${rate} %, avrundat till hel krona`
          : `engångsbelopp × ${rate} %, öretal bortfaller`,
        input: { basis, percent: rate },
        output: tax,
      })
    }
  } else {
    // Fallback: flat 30%, whole kronor (SFF 22 kap. 1 §)
    taxBranch = 'fallback'
    taxWithheld = calculateSidoinkomstTax(taxableIncome)
    steps.push({
      label: 'Skatteavdrag (30 % schablon)',
      formula: 'skattegrundande inkomst × 30 %',
      input: { taxable_income: taxableIncome },
      output: taxWithheld,
    })
  }

  // ─── Step 6a: Skatteavdrag only from cash pay (SFL 10 kap. 3 §) ───
  // "Skatteavdrag ska göras från kontant ersättning för arbete." Benefits
  // count in the underlag (SFL 11 kap. 4 §), but the tax is taken out of the
  // cash pay: with no cash nothing is withheld, a bilförmån included
  // (Skatteverket, SKV 401), and never more than the cash in whole kronor.
  // The rest is the employee's slutlig skatt; AGI ruta 001 reports what was
  // withheld. A negative tax (a correction run) is left as it is.
  const cashPay = Math.max(0, truncateToWholeKronor(grossSalary))
  if (taxWithheld > cashPay) {
    steps.push({
      label: 'Skatteavdrag begränsat till kontant lön',
      formula: 'skatteavdrag görs bara från kontant ersättning (SFL 10 kap. 3 §)',
      input: { tax: taxWithheld, cash_pay: cashPay },
      output: cashPay,
    })
    taxWithheld = cashPay
  }

  // Signed, as the booking and the förmån resolver read the rows: a positive
  // row repays the employee (line-item-roles.ts payslipLineSign).
  const netDeductionItems = input.lineItems.filter(li => li.isNetDeduction)
  const totalNetDeductions = r(0 - netDeductionItems.reduce((sum, li) => sum + li.amount, 0))

  // ─── Step 6b: Förhöjt skatteavdrag (SFL 11 kap. 22 §) ───
  // The extra the employee asked for, on top of the statutory tax above, in
  // the table and jämkning branches only, capped at the cash pay left after
  // that tax and the net deductions (lib/salary/extra-tax.ts). No row at all
  // when nothing is requested, so such a payslip's breakdown is unchanged.
  const extraTax = computeExtraTax({
    amount: input.extraTaxAmount,
    percentage: input.extraTaxPercentage,
    branch: taxBranch,
    taxableIncome,
    grossSalary,
    netDeductions: totalNetDeductions,
    statutoryTax: taxWithheld,
  })
  if (extraTax.step) steps.push(extraTax.step)
  const extraTaxWithheld = extraTax.extra
  taxWithheld += extraTaxWithheld

  // ─── Step 7: Net salary ───
  let netSalary = r(grossSalary - taxWithheld - totalNetDeductions)
  steps.push({
    label: 'Nettolön',
    formula: 'bruttolön − skatt − nettoavdrag',
    input: { gross: grossSalary, tax: taxWithheld, net_deductions: totalNetDeductions },
    output: netSalary,
  })

  // ─── Step 7a: Kostnadsersättning (skattefri) ───
  // Utlägg, skattefritt traktamente and skattefri milersättning are paid out
  // with the salary but are not lön: no skatteavdrag, no arbetsgivaravgifter,
  // no semesterunderlag, not in the AGI gross (travel-expenses.md). They ride
  // on the payout only, after tax and net deductions and before the
  // öresavrundning of the final amount.
  const reimbursementItems = input.lineItems.filter(li => TAX_FREE_REIMBURSEMENT_TYPES.includes(li.itemType))
  const taxFreeReimbursements = r(reimbursementItems.reduce((sum, li) => sum + li.amount, 0))
  if (taxFreeReimbursements !== 0) {
    netSalary = r(netSalary + taxFreeReimbursements)
    steps.push({
      label: 'Kostnadsersättning (skattefri)',
      formula: 'nettolön + skattefria ersättningar (utlägg, traktamente, milersättning)',
      input: { count: reimbursementItems.length, reimbursements: taxFreeReimbursements },
      output: netSalary,
    })
  }

  // ─── Step 7b: Öresavrundning (optional, hel krona) ───
  // Integer öre arithmetic: netSalary is already r()-rounded so netOre is
  // exact; rounding by remainder avoids float noise. Only positive payouts
  // round: a zero or negative net produces no payment-file line to round.
  // Direction is the company's net_rounding convention: 'up' (default, never
  // underpays) or 'nearest' (Fortnox parity; the öre difference can then be
  // negative and books as a 3740 credit).
  let netRounding = 0
  if (input.roundNetToWholeKrona && netSalary > 0) {
    const netOre = Math.round(netSalary * 100)
    const remainderOre = netOre % 100
    if (remainderOre !== 0) {
      const nearest = input.calculationPolicy?.net_rounding === 'nearest'
      const roundedOre = nearest ? Math.round(netOre / 100) * 100 : netOre + 100 - remainderOre
      netRounding = (roundedOre - netOre) / 100
      netSalary = roundedOre / 100
      steps.push({
        label: nearest ? 'Öresavrundning (närmaste hela krona)' : 'Öresavrundning (uppåt till hel krona)',
        formula: nearest ? 'nettolön avrundas till närmaste hela krona' : 'nettolön avrundas uppåt till hel krona',
        input: { net_before_rounding: r(netOre / 100), rounding: netRounding },
        output: netSalary,
      })
    }
  }

  // ─── Step 8: Employer contributions (avgifter) ───
  const avgifterCalc = calculateAvgifterRate(input, config, paymentYear)
  const avgifterBasis =
    input.fSkattStatus === 'f_skatt' || isNoUnderlagCategory(avgifterCalc.category)
      ? 0
      : r(grossSalary + totalBenefits)

  // Salary cap for the youth rate: the reduced rate applies only up to the
  // cap, the standard rate on the rest.
  let avgifterAmount: number
  if (avgifterCalc.category === 'youth' && config.avgifterYouthSalaryCap && avgifterBasis > config.avgifterYouthSalaryCap) {
    const reducedPart = multiplyOre(config.avgifterYouthSalaryCap, avgifterCalc.rate)
    const standardPart = multiplyOre(r(avgifterBasis - config.avgifterYouthSalaryCap), config.avgifterTotal)
    avgifterAmount = r(reducedPart + standardPart)
    steps.push(...avgifterCalc.steps)
    steps.push({
      label: 'Arbetsgivaravgifter (ungdomsrabatt med tak)',
      formula: `${fmtKr(config.avgifterYouthSalaryCap)} × ${fmtPct(avgifterCalc.rate)} + ${fmtKr(avgifterBasis - config.avgifterYouthSalaryCap)} × ${fmtPct(config.avgifterTotal)}`,
      input: { cap: config.avgifterYouthSalaryCap, reduced: reducedPart, standard: standardPart },
      output: avgifterAmount,
    })
  } else {
    avgifterAmount = multiplyOre(avgifterBasis, avgifterCalc.rate)
    steps.push(...avgifterCalc.steps)
    steps.push({
      label: 'Arbetsgivaravgifter',
      formula: `avgiftsunderlag × ${fmtPct(avgifterCalc.rate)}`,
      input: { avgifter_basis: avgifterBasis, rate: avgifterCalc.rate },
      output: avgifterAmount,
    })
  }

  // ─── Step 8b: Växa-stöd refund (information only) ───
  const vaxaStod = vaxaStodRefundNotice(input, config, avgifterCalc.category, avgifterBasis)
  if (vaxaStod) steps.push(vaxaStod.step)

  // ─── Step 9: Vacation accrual ───
  // Vacation basis = baseSalary (computed at the top) + any *additional*
  // vacation-basis line items (overtime, bonus, extra hours at timlön, etc).
  // The payslip's own Grundlön/Timlön row was dropped at the top: it is
  // created at employee-add time and represents the same baseSalary.
  // Hourly pay adds its semesterlönegrundande frånvaro (absenceBasis above).
  const vacationBasis = r(baseSalary + vacationBasisAdditions(input.lineItems) + absenceBasis)
  let vacationAccrual: number
  if (input.vacationRule === 'none') {
    vacationAccrual = 0
    steps.push({
      label: 'Semesteravsättning (avstängd)',
      formula: 'ingen semesteravsättning bokförs: semester ingår i månadslönen',
      input: {},
      output: 0,
    })
  } else if (input.vacationRule === 'semesterersattning') {
    vacationAccrual = 0
    steps.push({
      label: 'Semesteravsättning (semesterersättning betald direkt)',
      formula: `ingen avsättning: ${fmtPct(resolveVacationPayRate(input.vacationDaysPerYear, input.vacationPayRate))} betalas ut på varje lön`,
      input: {},
      output: 0,
    })
  } else if (input.vacationRule === 'procentregeln') {
    const rate = resolveVacationPayRate(input.vacationDaysPerYear, input.vacationPayRate)
    if (absenceBasisStep) steps.push(absenceBasisStep)
    vacationAccrual = multiplyOre(vacationBasis, rate)
    steps.push({
      label: `Semesteravsättning (procentregeln ${fmtPct(rate)})`,
      formula: `semesterunderlag × ${fmtPct(rate)}`,
      input: { vacation_basis: vacationBasis, rate },
      output: vacationAccrual,
    })
  } else {
    // Sammalöneregeln (§16a): employee keeps regular salary during vacation
    // + semestertillägg per vacation day (min 0.43%, often 0.8% per CBA)
    // Accrual = tillägg (salary cost is already in normal monthly expense),
    // plus the semesterlön of the rörliga lönedelar below. The liability
    // (2920) for sammalöneregeln is those two portions, since the base salary
    // is expensed monthly regardless of vacation.
    //
    // The tillägg is a share of the MONTHLY salary per vacation day, never of
    // the dagslön. Valuing it off a daily rate under-provisioned 2920 by the
    // whole divisor, while a taken day's tillägg is valued at the monthly
    // base (dayValueSek in semesterberedning.ts), so the liability drifted
    // further negative with every taken day.
    //
    // Only the month's earned share accrues. The full annual entitlement used
    // to be booked in every single run; the two errors partly cancelled, which
    // is why the monthly total looked plausible while both halves were wrong.
    //
    // Use baseSalary (degree-adjusted): a 50% part-timer's tillägg should be
    // half a full-timer's, not the same. The schedule divisor deliberately
    // plays no part: semestertillägg does not depend on workdays per week.
    const daysEarnedThisMonth = input.vacationDaysPerYear / 12
    const tillagg = r(baseSalary * input.semestertillaggRate * daysEarnedThisMonth)
    vacationAccrual = tillagg
    steps.push({
      label: `Semesteravsättning (sammalöneregeln, tillägg ${fmtPct(input.semestertillaggRate)})`,
      formula: `månadslön × ${fmtPct(input.semestertillaggRate)} × semesterdagar / 12`,
      input: {
        monthly_base: baseSalary,
        semestertillagg_rate: input.semestertillaggRate,
        vacation_days_per_year: input.vacationDaysPerYear,
        days_earned_this_month: roundQuantity(daysEarnedThisMonth),
      },
      output: vacationAccrual,
    })

    // Rörliga lönedelar (Semesterlagen 16 a § tredje stycket): OB, övertid,
    // bonus and provision are not in the monthly salary that runs through
    // the vacation, so they earn their own semesterlön, the semesterlön
    // percentage of the variable pay (lib/salary/variable-vacation-pay.ts).
    // It is paid after the semesterår ends, so until then it is a liability:
    // it accrues here with the tillägg and books on 2920/2940 like it. A run
    // without variable pay accrues exactly what it did before.
    //
    // A central kollektivavtal may let it be paid with each salary instead
    // (2 a § andra stycket): what this payslip pays that way is no
    // liability, so it lowers the variable part, at most to nothing
    // (settledWithSalary, the figure the payout after the semesterår and the
    // year-end liability subtract too; run-calculation refuses a larger one).
    const variablePay = sammaloneVariablePay(input.lineItems)
    if (variablePay !== 0) {
      const variableRate = resolveVacationPayRate(input.vacationDaysPerYear, input.vacationPayRate)
      const earned = roundOre(variablePay * variableRate)
      const settled = settledWithSalary(variableVacationPaidWithSalary(input.lineItems), variablePay, variableRate)
      const variablePart = roundOre(earned - settled)
      vacationAccrual = roundOre(tillagg + variablePart)
      steps.push({
        label: `Semesteravsättning rörliga lönedelar (sammalöneregeln ${fmtPct(variableRate)})`,
        formula:
          settled > 0
            ? `rörlig lön (OB, övertid, bonus, provision) × ${fmtPct(variableRate)} − utbetalt med lönen enligt kollektivavtal`
            : `rörlig lön (OB, övertid, bonus, provision) × ${fmtPct(variableRate)}`,
        input:
          settled > 0
            ? { variable_pay: variablePay, rate: variableRate, paid_with_salary: settled }
            : { variable_pay: variablePay, rate: variableRate },
        output: variablePart,
      })
    }
  }

  // ─── Step 10: Avgifter on vacation accrual ───
  const vacationAccrualAvgifter = multiplyOre(vacationAccrual, avgifterCalc.rate)
  steps.push({
    label: 'Arbetsgivaravgifter på semesteravsättning',
    formula: `semesteravsättning × ${fmtPct(avgifterCalc.rate)}`,
    input: { vacation_accrual: vacationAccrual, avgifter_rate: avgifterCalc.rate },
    output: vacationAccrualAvgifter,
  })

  // totalEmployerCost deliberately EXCLUDES netRounding: payslip summary,
  // run KPI cards and the lönejournal all recompute this figure as
  // gross + avgifter + semester + avgifter-på-semester from stored columns,
  // so including the rounding only here would print two different totals on
  // the same payslip. The öre cost is still real and lives in the ledger as
  // the 3740 debit.
  const totalEmployerCost = r(grossSalary + avgifterAmount + vacationAccrual + vacationAccrualAvgifter)
  steps.push({
    label: 'Total arbetsgivarkostnad',
    formula: 'bruttolön + avgifter + semesteravsättning + avgifter på semester',
    input: { gross: grossSalary, avgifter: avgifterAmount, vacation_accrual: vacationAccrual, vacation_avgifter: vacationAccrualAvgifter },
    output: totalEmployerCost,
  })

  return {
    grossSalary,
    grossDeductions: totalGrossDeductions,
    benefitValues: totalBenefits,
    taxableIncome,
    taxWithheld,
    extraTaxWithheld,
    netDeductions: totalNetDeductions,
    taxFreeReimbursements,
    netSalary,
    netRounding,
    avgifterRate: avgifterCalc.rate,
    avgifterAmount,
    avgifterBasis,
    avgifterCategory: avgifterCalc.category,
    vacationAccrual,
    vacationAccrualAvgifter,
    vacationCompensation,
    totalEmployerCost,
    vaxaStodRefund: vaxaStod?.refund ?? null,
    personnummerUnreadable: avgifterCalc.personnummerUnreadable === true,
    steps,
  }
}

/**
 * Växa-stöd no longer lowers the avgifter (Lag 2025:1334,
 * lib/salary/vaxa-stod.ts): the sats stays whatever age decides, and the
 * company applies for the refund after filing. This notes the expected
 * refund: the avgifter except ålderspensionsavgiften on the underlag up to
 * the monthly cap, which leaves the employer the 10,21 % the reduced sats
 * used to charge (swedish-payroll social-charges.md).
 *
 * The amount is stated only where that is unambiguous: an employee on the
 * full sats whose employment started on or after 2024-05-01 (the configured
 * cap). With ungdomsrabatt the paid avgift is already reduced and how the two
 * combine is not defined here, and an earlier employment has a lower cap the
 * payroll config does not carry: both get the notice without an amount. So
 * does a month with FoU-avdrag, which makes the refund lower (Skatteverket,
 * Forskningsavdrag: "innebär det att växa-stöd i form av återbetalning av
 * arbetsgivaravgifterna blir lägre").
 * Reduced 67+ and exempt rows pay nothing beyond ålderspensionsavgiften, so
 * there is nothing to refund and no notice.
 */
function vaxaStodRefundNotice(
  input: SalaryCalculationInput,
  config: PayrollConfig,
  category: AvgifterCalculation['category'],
  avgifterBasis: number,
): { refund: VaxaStodRefund; step: CalculationStep } | null {
  const vaxaWindow = { eligible: input.vaxaStodEligible, start: input.vaxaStodStart, end: input.vaxaStodEnd }
  if (!isVaxaStodRefundMonth(vaxaWindow, input.paymentDate)) return null
  if (avgifterBasis <= 0 || (category !== 'standard' && category !== 'youth')) return null

  const label = VAXA_STOD_REFUND_STEP_LABEL
  const windowInput = { vaxa_start: input.vaxaStodStart ?? '', vaxa_end: input.vaxaStodEnd ?? '' }
  const withoutAmount = (reason: string) => ({
    refund: { amount: null },
    step: { label, formula: `växa-stöd sänker inte avgiften; ${reason}`, input: windowInput, output: null },
  })

  if (category === 'youth') {
    return withoutAmount('beloppet beräknas inte här när ungdomsrabatt tillämpas')
  }
  if (input.rdDeduction) {
    return withoutAmount('beloppet beräknas inte här när FoU-avdrag görs, som sänker återbetalningen')
  }
  const cap = config.avgifterVaxaStodCap
  if (cap === null || cap <= 0 || !input.employmentStart) {
    return withoutAmount('beloppet beräknas inte här')
  }
  if (input.employmentStart < VAXA_STOD_CONFIGURED_CAP_FROM) {
    return withoutAmount(`beloppet beräknas inte här för anställningar före ${VAXA_STOD_CONFIGURED_CAP_FROM}`)
  }

  const refundRate = Math.round((config.avgifterTotal - config.avgifterAlderspension) * 10000) / 10000
  const refundBasis = Math.min(avgifterBasis, cap)
  const amount = multiplyOre(refundBasis, refundRate)
  return {
    refund: { amount },
    step: {
      label,
      formula: `växa-stöd sänker inte avgiften; förväntad återbetalning ${fmtKr(refundBasis)} × ${fmtPct(refundRate)} (avgifter utom ålderspensionsavgift, tak ${fmtKr(cap)}/mån)`,
      input: { ...windowInput, refund_basis: refundBasis, refund_rate: refundRate, cap },
      output: amount,
    },
  }
}

// ============================================================
// Avgifter calculation
// ============================================================

/**
 * Determine the arbetsgivaravgifter rate from F-skatt status and age.
 * Växa-stöd plays no part: since Lag (2025:1334) it is a refund applied for
 * after filing, never a reduced sats (vaxaStodRefundNotice).
 */
export function calculateAvgifterRate(
  input: SalaryCalculationInput,
  config: PayrollConfig,
  paymentYear: number
): AvgifterCalculation {
  const steps: CalculationStep[] = []

  if (input.fSkattStatus === 'f_skatt') {
    steps.push({
      label: 'Avgiftskategori',
      formula: 'F-skatt: inga arbetsgivaravgifter',
      input: {},
      output: null,
    })
    return { rate: 0, amount: 0, basis: 0, category: 'exempt', steps }
  }

  if (input.sportsCompensation) {
    steps.push({
      label: 'Avgiftskategori',
      formula: 'Idrottsersättning: inga arbetsgivaravgifter',
      input: {},
      output: null,
    })
    return { rate: 0, amount: 0, basis: 0, category: SPORTS_COMPENSATION_CATEGORY, steps }
  }

  if (input.foreignSocialInsurance) {
    steps.push({
      label: 'Avgiftskategori',
      formula: 'Annat lands socialförsäkring (A1-intyg): inga arbetsgivaravgifter',
      input: {},
      output: null,
    })
    return { rate: 0, amount: 0, basis: 0, category: FOREIGN_SOCIAL_INSURANCE_CATEGORY, steps }
  }

  // Decrypt personnummer to calculate age
  let pnr: string
  try {
    pnr = decryptPersonnummer(input.personnummer)
  } catch {
    // Without the age the rate is unknown. The standard rate is only a
    // placeholder that keeps the figures defined; personnummerUnreadable
    // tells the caller this is no calculation (run-calculation.ts leaves the
    // row uncalculated, so approval, booking and the AGI refuse it).
    return {
      rate: config.avgifterTotal,
      amount: 0,
      basis: 0,
      category: 'standard',
      personnummerUnreadable: true,
      steps: [{
        label: 'Avgiftskategori',
        formula: `Standard ${fmtPct(config.avgifterTotal)} (personnummer kunde inte dekrypteras)`,
        input: {},
        output: null,
      }],
    }
  }

  const ageAtYearStart = calculateAgeAtYearStart(pnr, paymentYear)
  // The age tier the vacation year close shares (avgift-tier.ts).
  const tier = avgiftAgeTier(pnr, paymentYear, config.reducedAvgiftAge)

  // Born ≤1937: 0%
  const birthYear = parseInt(pnr.slice(0, 4))
  if (tier === 'exempt') {
    steps.push({
      label: 'Avgiftskategori',
      formula: 'Född 1937 eller tidigare: inga arbetsgivaravgifter',
      input: { birth_year: birthYear },
      output: null,
    })
    return { rate: 0, amount: 0, basis: 0, category: 'exempt', steps }
  }

  // 67+ at year start (reduced: only ålderspension)
  if (tier === 'reduced') {
    steps.push({
      label: 'Avgiftskategori',
      formula: `Ålder ${ageAtYearStart} år: reducerad avgift ${fmtPct(config.avgifterReduced65plus)} (endast ålderspensionsavgift)`,
      input: { age: ageAtYearStart, threshold: config.reducedAvgiftAge },
      output: null,
    })
    return { rate: config.avgifterReduced65plus, amount: 0, basis: 0, category: 'reduced_65plus', steps }
  }

  // Youth rate (ungdomsrabatt 2026-2027, Prop. 2025/26:66):
  //   "personer som vid årets ingång har fyllt 18 men inte 23 år"
  // → eligible at årets ingång: age >= 18 AND age < 23 (i.e. age ≤ 22 on Jan 1).
  // The Riksdag betänkande's "19-23-åringar" wording is colloquial: those
  // eligible at year start (18-22) become 19-23 during the year. We test the
  // year-start age, not the during-year age. Skatteverket's AGI validator
  // rejects 23-year-olds at year start as not eligible.
  // calculateAgeAtYearStart is birth-year based (2026: born 2003-2007), so
  // January 1 birthdays land in the correct Skatteverket cohort.
  // Active period: 1 April 2026 - 30 September 2027.
  if (config.avgifterYouthRate !== null && ageAtYearStart >= 18 && ageAtYearStart <= 22) {
    const [, monthStr] = input.paymentDate.split('-')
    const month = parseInt(monthStr)
    const isYouthPeriod = (paymentYear === 2026 && month >= 4) || (paymentYear === 2027 && month <= 9)
    if (isYouthPeriod) {
      steps.push({
        label: 'Avgiftskategori',
        formula: `Ungdomsrabatt (vid årets ingång ${ageAtYearStart} år): ${fmtPct(config.avgifterYouthRate)} på första ${fmtKr(config.avgifterYouthSalaryCap ?? 0)}/mån`,
        input: { age_at_year_start: ageAtYearStart, cap: config.avgifterYouthSalaryCap ?? 0 },
        output: null,
      })
      return { rate: config.avgifterYouthRate, amount: 0, basis: 0, category: 'youth', steps }
    }
  }

  // Standard rate
  steps.push({
    label: 'Avgiftskategori',
    formula: `Standard ${fmtPct(config.avgifterTotal)}`,
    input: { age: ageAtYearStart },
    output: null,
  })
  return { rate: config.avgifterTotal, amount: 0, basis: 0, category: 'standard', steps }
}

// ============================================================
// Helpers
// ============================================================

export function isJamkningValid(
  validFrom: string | null,
  validTo: string | null,
  paymentDate: string
): boolean {
  if (!validFrom || !validTo) return false
  return paymentDate >= validFrom && paymentDate <= validTo
}
