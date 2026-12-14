import type { SalaryLineItemType } from '@/types'

/**
 * The payslip line types a company pay type (lib/salary/pay-types.ts) can be
 * built on: every type a person or another system can send, never the
 * derived öresavrundning or a text row. The database keeps its own copy in
 * salary_pay_types_item_type_check (migration 20261210222100). Client-safe:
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

/**
 * The line types a pay type may be built on to be open to employees, who
 * report a quantity of it through their own login (employee_pay_input_reports,
 * lib/salary/pay-input-reports.ts): today 'other' only, the taxable pay a
 * restid or mattillägg is. Milersättning goes through the körjournal
 * (mileage_trips), whose trip carries the odometer, route and purpose;
 * traktamente needs a reseräkning (overnight stay, distance, meals); the
 * rest is the employer's to set (salaries, benefits, deductions,
 * corrections) or derived by the run (absence, OB, overtime). The database
 * keeps its own copy in salary_pay_types_employee_reportable_check (migration
 * 20261214153917), which also asks for a default price above zero: the
 * report gives a quantity, and the run prices it at the pay type's price.
 */
export const EMPLOYEE_REPORTABLE_ITEM_TYPES = ['other'] as const satisfies readonly PayTypeItemType[]

/** Whether a pay type on this line type may be opened to employees. */
export function isEmployeeReportableItemType(itemType: string): boolean {
  return (EMPLOYEE_REPORTABLE_ITEM_TYPES as readonly string[]).includes(itemType)
}

/**
 * What keeps a pay type from opening to employees, or null when nothing
 * does: a line type they may not report, or no price above zero to pay the
 * quantity they report at. The pay type service and its dialog both ask
 * here; salary_pay_types_employee_reportable_check holds the same in the
 * database.
 */
export function employeeReportableProblem(payType: {
  item_type: string
  default_unit_price: number | null
}): 'item_type' | 'default_unit_price' | null {
  if (!isEmployeeReportableItemType(payType.item_type)) return 'item_type'
  if (payType.default_unit_price === null || !(payType.default_unit_price > 0)) return 'default_unit_price'
  return null
}
