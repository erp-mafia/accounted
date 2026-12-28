/**
 * The avgifter categories of a payslip calculated as pay that is no underlag
 * for arbetsgivaravgifter: idrottsersättning (sports-compensation.ts) and
 * another country's social insurance (foreign-social-insurance.ts). Frozen on
 * the row, so the month is declared in FK131-FK134 as it was calculated,
 * whatever the employee card says today. F-skatt is another rule
 * (isFSkattPayslip in declared-avgifter.ts).
 *
 * Pure.
 */
import { FOREIGN_SOCIAL_INSURANCE_AVGIFT_ERROR, FOREIGN_SOCIAL_INSURANCE_CATEGORY } from './foreign-social-insurance'
import { SPORTS_COMPENSATION_AVGIFT_ERROR, SPORTS_COMPENSATION_CATEGORY } from './sports-compensation'

const AVGIFT_ERRORS = new Map<string, string>([
  [SPORTS_COMPENSATION_CATEGORY, SPORTS_COMPENSATION_AVGIFT_ERROR],
  [FOREIGN_SOCIAL_INSURANCE_CATEGORY, FOREIGN_SOCIAL_INSURANCE_AVGIFT_ERROR],
])

/** Whether the payslip was calculated as pay that is no underlag for arbetsgivaravgifter. */
export function isNoUnderlagCategory(category: string | null | undefined): boolean {
  return category != null && AVGIFT_ERRORS.has(category)
}

/** What to say about an avgift typed in on such a payslip; null for every other category. */
export function noUnderlagAvgiftError(category: string | null | undefined): string | null {
  return (category != null && AVGIFT_ERRORS.get(category)) || null
}
