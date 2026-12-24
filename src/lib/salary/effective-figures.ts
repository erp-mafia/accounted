import { roundOre } from '@/lib/money'
import { avgifterToPayForRun, hasAvgifterDeductions, payslipsAsBooked } from './avgifter-to-pay'
import { isFSkattStatus } from './declared-avgifter'
import { effectiveNetPayout } from './payment/effective-net'
import type { RegionalSupportRunRow } from './regional-support'

/**
 * Effective per-employee payroll figures: what the booking, the AGI and the
 * bank file actually use once the review-step overrides (avancerat läge) are
 * applied. The stored salary_run_employees columns keep the engine's raw
 * values (the calculation trace needs them); every surface that SHOWS a
 * figure reads it through this module so a preview, a payslip read, a run
 * total and the lönejournal cannot disagree with the posted verifikat.
 *
 * The rules mirror salaryRunDataFromRows (salary-entries.ts), which feeds
 * the booking:
 *  - tax = tax_withheld_override ?? tax_withheld
 *  - extra tax = the förhöjt skatteavdrag inside that tax
 *    (extra_tax_withheld), 0 when an override replaced the tax: the
 *    override is one figure and has no split
 *  - net moves by the same amount the tax override moves it
 *    (effectiveNetPayout, the figure written into the payment file)
 *  - avgifter = avgifter_amount_override ?? avgifter_amount, except for
 *    F-skatt payees: they form no underlag for arbetsgivaravgifter, so the
 *    AGI and the booking ignore an avgifter override on such rows
 *    (isFSkattStatus) and so does this helper
 *  - employer cost = gross + avgifter + vacation accrual + its avgifter,
 *    the engine's own definition with the effective avgifter
 *
 * Pure (no server imports): the run page's KPI cards use it client-side.
 */
export interface EffectiveFiguresInput {
  gross_salary: number
  tax_withheld: number
  /** Rows calculated before the column existed read as 0. */
  extra_tax_withheld?: number | null
  tax_withheld_override?: number | null
  net_salary: number
  avgifter_amount: number
  avgifter_amount_override?: number | null
  vacation_accrual: number
  vacation_accrual_avgifter: number
  employee?: { f_skatt_status?: string | null } | null
}

export interface EffectiveFigures {
  gross_salary: number
  tax_withheld: number
  /** The part of tax_withheld that is the requested förhöjt skatteavdrag. */
  extra_tax_withheld: number
  net_salary: number
  avgifter_amount: number
  vacation_accrual: number
  employer_cost: number
  tax_overridden: boolean
  avgifter_overridden: boolean
}

export function effectiveRow(sre: EffectiveFiguresInput): EffectiveFigures {
  const gross = Number(sre.gross_salary) || 0
  const rawTax = Number(sre.tax_withheld) || 0
  const taxOverride = sre.tax_withheld_override ?? null
  const tax = taxOverride ?? rawTax
  const net = roundOre(
    effectiveNetPayout({
      net_salary: Number(sre.net_salary) || 0,
      tax_withheld: rawTax,
      tax_withheld_override: taxOverride,
    }),
  )
  const fSkatt = isFSkattStatus(sre.employee?.f_skatt_status)
  const avgifterOverride = fSkatt ? null : (sre.avgifter_amount_override ?? null)
  const avgifter = avgifterOverride ?? (Number(sre.avgifter_amount) || 0)
  const vacationAccrual = Number(sre.vacation_accrual) || 0
  const vacationAccrualAvgifter = Number(sre.vacation_accrual_avgifter) || 0
  return {
    gross_salary: gross,
    tax_withheld: tax,
    extra_tax_withheld: taxOverride === null ? Number(sre.extra_tax_withheld) || 0 : 0,
    net_salary: net,
    avgifter_amount: avgifter,
    vacation_accrual: vacationAccrual,
    employer_cost: roundOre(gross + avgifter + vacationAccrual + vacationAccrualAvgifter),
    tax_overridden: taxOverride !== null,
    avgifter_overridden: avgifterOverride !== null,
  }
}

export interface EffectiveRunTotals {
  total_gross: number
  total_tax: number
  total_net: number
  total_avgifter: number
  total_vacation_accrual: number
  total_employer_cost: number
}

/**
 * Run totals summed from the effective per-employee figures. Each step is
 * rounded to whole öre so a sum over many rows carries no binary drift.
 */
export function effectiveRunTotals(rows: EffectiveFiguresInput[]): EffectiveRunTotals {
  const totals: EffectiveRunTotals = {
    total_gross: 0,
    total_tax: 0,
    total_net: 0,
    total_avgifter: 0,
    total_vacation_accrual: 0,
    total_employer_cost: 0,
  }
  for (const sre of rows) {
    const eff = effectiveRow(sre)
    totals.total_gross = roundOre(totals.total_gross + eff.gross_salary)
    totals.total_tax = roundOre(totals.total_tax + eff.tax_withheld)
    totals.total_net = roundOre(totals.total_net + eff.net_salary)
    totals.total_avgifter = roundOre(totals.total_avgifter + eff.avgifter_amount)
    totals.total_vacation_accrual = roundOre(totals.total_vacation_accrual + eff.vacation_accrual)
    totals.total_employer_cost = roundOre(totals.total_employer_cost + eff.employer_cost)
  }
  return totals
}

export interface DeclaredAvgifterNote {
  /** Öre-exact run avgifter, the total the run page shows (effectiveRunTotals). */
  computed: number
  /** The whole-krona underlag the declared amount is computed on. */
  declaredUnderlag: number
  /** Whole kronor: the avgift on that underlag, before any avdrag. */
  beforeDeductions: number
  /** Whole kronor: the FoU-avdrag (FK475), 0 without one. */
  rdDeduction: number
  /** Whole kronor: the avdrag for regionalt stöd (FK476), 0 without one. */
  regionalSupport: number
  /** Whole kronor: what the AGI declares (FK487) and Skatteverket draws, after the avdrag. */
  declared: number
}

/**
 * The run's öre-exact avgifter next to the whole-krona amount its AGI
 * declares, for the "Deklarerad avgift (hela kronor)" line (crm#1149).
 * Skatteverket computes the avgift on whole-krona underlag with öretal
 * dropped, so the declared amount is usually a krona or so below the sum of
 * the per-employee avgifter; without the line a reader compares 1 086,12 on
 * the run page with 1 085 on the AGI and the skattekonto and concludes the
 * rounding is wrong. With a FoU-avdrag or regionalt stöd the declared amount
 * is lower by the avdrag too, which the note carries apart from the rounding.
 * The declared side is avgifterToPayForRun, the call the AGI generator files
 * FK487 with, so the two cannot disagree.
 *
 * null when the two agree: nothing to explain.
 */
export function declaredAvgifterNote(
  rows: Array<EffectiveFiguresInput & RegionalSupportRunRow>,
  calculationParams: Record<string, unknown> | null | undefined,
): DeclaredAvgifterNote | null {
  const computed = effectiveRunTotals(rows).total_avgifter
  const { beforeDeductions, rdDeduction, regionalSupport, amount } = avgifterToPayForRun(rows, calculationParams)
  if (amount === computed && !rdDeduction && !regionalSupport) return null
  return {
    computed,
    declaredUnderlag: beforeDeductions.totalUnderlag,
    beforeDeductions: beforeDeductions.totalAmount,
    rdDeduction: rdDeduction?.deduction ?? 0,
    regionalSupport: regionalSupport?.deduction ?? 0,
    declared: amount,
  }
}

/** A payslip with the run it is on, as a report over many runs reads it. */
export interface PayslipWithRun extends RegionalSupportRunRow {
  salary_run_id: string
  salary_run: { calculation_params?: Record<string, unknown> | null }
}

/**
 * The FoU-avdrag and the regionalt stöd the booked runs behind the payslips
 * took off their arbetsgivaravgifter, whole kronor: each run from its own
 * snapshot, as its verifikat was (payslipsAsBooked). The payslips are whole
 * runs, never a part of one.
 */
export function avgifterDeductionsOfRuns(payslips: readonly PayslipWithRun[]): { rdDeduction: number; regionalSupport: number } {
  const runs = new Map<string, PayslipWithRun[]>()
  for (const payslip of payslips) {
    if (!hasAvgifterDeductions(payslip.salary_run.calculation_params)) continue
    runs.set(payslip.salary_run_id, [...(runs.get(payslip.salary_run_id) ?? []), payslip])
  }
  const sum = { rdDeduction: 0, regionalSupport: 0 }
  for (const roster of runs.values()) {
    const { rdDeduction, regionalSupport } = avgifterToPayForRun(payslipsAsBooked(roster), roster[0].salary_run.calculation_params)
    sum.rdDeduction += rdDeduction?.deduction ?? 0
    sum.regionalSupport += regionalSupport?.deduction ?? 0
  }
  return sum
}
