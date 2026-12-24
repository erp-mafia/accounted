import { declaredAvgifterForRun, type DeclaredAvgifterWithOverrides } from './declared-avgifter'
import { RD_DEDUCTION_PARAM, rdDeductionForRun, type RdDeduction } from './rd-deduction'
import {
  regionalSupportEnabled,
  regionalSupportForRun,
  type RegionalSupport,
  type RegionalSupportRunRow,
} from './regional-support'

/**
 * The arbetsgivaravgifter a run's AGI declares and Skatteverket draws (FK487):
 * the declared avgift (declared-avgifter.ts) less the avdrag that lower it,
 * FoU-avdrag (FK475, rd-deduction.ts) and regionalt stöd (FK476,
 * regional-support.ts).
 *
 * The one answer to "what does the company pay": the AGI generator files it,
 * and the run page, the Lönesammanställning, the MCP answers and the cash
 * forecast show it. declaredAvgifterForRun alone is the avgift BEFORE the
 * avdrag, and so are the run's stored totals (salary_runs.total_avgifter,
 * total_employer_cost). The booking reaches the same amount on 2731 from its
 * own roster rows (salary-entries.ts).
 *
 * Pure: the run page imports it into a client bundle.
 */
export interface AvgifterToPay {
  /** The declared avgift before the avdrag, with its underlag and categories. */
  beforeDeductions: DeclaredAvgifterWithOverrides
  rdDeduction: RdDeduction | null
  regionalSupport: RegionalSupport | null
  /** FK487, whole kronor. */
  amount: number
}

export function avgifterToPayForRun(
  rows: RegionalSupportRunRow[],
  calculationParams: Record<string, unknown> | null | undefined,
): AvgifterToPay {
  const beforeDeductions = declaredAvgifterForRun(rows, calculationParams)
  const rdDeduction = rdDeductionForRun(rows, calculationParams)
  const regionalSupport = regionalSupportForRun(rows, calculationParams)
  return {
    beforeDeductions,
    rdDeduction,
    regionalSupport,
    amount: beforeDeductions.totalAmount - (rdDeduction?.deduction ?? 0) - (regionalSupport?.deduction ?? 0),
  }
}

/**
 * A booked run's payslips as its verifikat holds them. The F-skatt on today's
 * employee card is left out: it can have changed since the booking, and a
 * payslip of a person with F-skatt was stored without underlag anyway.
 */
export function payslipsAsBooked<T extends { employee?: object | null }>(payslips: readonly T[]): T[] {
  return payslips.map((payslip) => ({ ...payslip, employee: payslip.employee && { ...payslip.employee, f_skatt_status: null } }) as T)
}

/** Whether a run was calculated with an avdrag, so that its rows are worth reading for one. */
export function hasAvgifterDeductions(calculationParams: Record<string, unknown> | null | undefined): boolean {
  return calculationParams?.[RD_DEDUCTION_PARAM] != null || regionalSupportEnabled(calculationParams)
}

/** What an answer with the run's totals adds for an agent: nothing for a run without an avdrag. */
export function avgifterDeductionFields(
  rows: RegionalSupportRunRow[],
  calculationParams: Record<string, unknown> | null | undefined,
): { rd_deduction_amount?: number; regional_support_amount?: number; avgifter_to_pay_amount?: number } {
  if (!hasAvgifterDeductions(calculationParams)) return {}
  const { rdDeduction, regionalSupport, amount } = avgifterToPayForRun(rows, calculationParams)
  if (!rdDeduction && !regionalSupport) return {}
  return {
    ...(rdDeduction ? { rd_deduction_amount: rdDeduction.deduction } : {}),
    ...(regionalSupport ? { regional_support_amount: regionalSupport.deduction } : {}),
    avgifter_to_pay_amount: amount,
  }
}
