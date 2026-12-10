import type { SalaryLineItemType } from '@/types'

/**
 * The payslip line types a company pay type (lib/salary/pay-types.ts) can be
 * built on: every type a person or another system can send, never the
 * derived öresavrundning or a text row. The database keeps its own copy in
 * salary_pay_types_item_type_check (migration 20261210220100). Client-safe:
 * the settings dialog lists them.
 */
export const PAY_TYPE_ITEM_TYPES = [
  'monthly_salary',
  'hourly_salary',
  'overtime',
  'overtime_50',
  'overtime_100',
  'ob_weekday_evening',
  'ob_weekend',
  'ob_night',
  'ob_holiday',
  'bonus',
  'commission',
  'gross_deduction_pension',
  'gross_deduction_other',
  'benefit_car',
  'benefit_housing',
  'benefit_meals',
  'benefit_wellness',
  'benefit_bike',
  'benefit_other',
  'sick_karens',
  'sick_day2_14',
  'sick_day15_plus',
  'vab',
  'parental_leave',
  'vacation',
  'semesterersattning',
  'traktamente_taxfree',
  'traktamente_taxable',
  'mileage_taxfree',
  'mileage_taxable',
  'expense_reimbursement',
  'net_deduction_advance',
  'net_deduction_union',
  'net_deduction_benefit_payment',
  'net_deduction_other',
  'correction',
  'other',
] as const satisfies readonly SalaryLineItemType[]

export type PayTypeItemType = (typeof PAY_TYPE_ITEM_TYPES)[number]
