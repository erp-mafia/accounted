// What the approver of a new or a changed employee reads. The two staging
// tools state the register's own fields, which the plain review
// (GenericPreview) shows under their labels once they are laid out here.

import { inOrder } from './preview-facts'

type Facts = Record<string, unknown>

/** The order a person checks a new employee in: who, the employment, the pay, the tax, the vacation, what the company claims for them, where to pay, and the rest. */
export const READING_ORDER = [
  'name',
  'personnummer_masked',
  'employee_number',
  'employment_type',
  'personnel_category',
  'employment_start',
  'employment_end',
  'salary_type',
  'monthly_salary',
  'hourly_rate',
  'employment_degree',
  'hours_per_week',
  'workdays_per_week',
  'f_skatt_status',
  'is_sidoinkomst',
  'tax_table_number',
  'tax_column',
  'tax_municipality',
  'jamkning_percentage',
  'jamkning_valid_from',
  'jamkning_valid_to',
  'extra_tax_amount',
  'extra_tax_percentage',
  'sports_compensation',
  'foreign_social_insurance_from',
  'foreign_social_insurance_to',
  'vacation_rule',
  'vacation_days_per_year',
  'semestertillagg_rate',
  'vacation_pay_rate',
  'vaxa_stod_eligible',
  'vaxa_stod_start',
  'vaxa_stod_end',
  'regional_support',
  'rd_deduction',
  'fora_fok_id',
  'fora_fok_start_date',
  'clearing_number',
  'bank_account_number',
  'bank_details_provided',
  'email',
  'phone',
  'address_line1',
  'postal_code',
  'city',
  'workplace_street',
  'workplace_city',
  'workplace_several',
  'arbetsstallenummer',
  'default_dimensions',
]

/** The register's own answers (CreateEmployeeSchema's defaults, pinned by the test): left out, so what differs from them is seen. */
export const UNSAID: Facts = {
  employment_degree: 100,
  hours_per_week: 40,
  workdays_per_week: 5,
  f_skatt_status: 'a_skatt',
  is_sidoinkomst: false,
  vacation_rule: 'procentregeln',
  vacation_days_per_year: 25,
  semestertillagg_rate: 0.0043,
  vaxa_stod_eligible: false,
  workplace_several: false,
}

/** The staged amount of each salary type: beside it, the type itself says nothing more. */
const PAY_OF_TYPE = new Map<unknown, string>([
  ['monthly', 'monthly_salary'],
  ['hourly', 'hourly_rate'],
])

/**
 * A new employee as the approval saves them: gnubok_create_employee stages a
 * part of it as its preview and all of it as its params.
 */
export function newEmployeeFacts(data: Facts, params?: Facts | null): Facts {
  const { first_name, last_name, default_dimensions: bag, ...saved } = { ...data, ...params }
  const facts: Facts = Object.fromEntries(Object.entries(saved).filter(([key, value]) => UNSAID[key] !== value))
  facts.name = [first_name, last_name].filter(Boolean).join(' ')
  facts.default_dimensions = Object.entries(bag ?? {}).map(([dimension, code]) => `${dimension}: ${code}`)
  const pay = PAY_OF_TYPE.get(facts.salary_type)
  if (pay && facts[pay] != null) delete facts.salary_type
  // A column of the tax table says nothing where no table is used.
  if (facts.tax_table_number == null) delete facts.tax_column
  // The account itself is stated where there is one to pay to.
  if (facts.bank_account_number) delete facts.bank_details_provided
  return inOrder(READING_ORDER, facts)
}

/** The label a changed field reads under, where it is not the field's own name. */
export const CHANGED_AS: Record<string, string> = { is_active: 'active' }

/**
 * gnubok_update_employee lists its changes as { field, from, to }: by their
 * field they read as any other update's, each with what it held.
 */
export function changedEmployeeFacts(data: Facts): Facts {
  if (!Array.isArray(data.changes)) return data
  const listed = data.changes as Array<{ field: string; from: unknown; to: unknown }>
  return {
    ...data,
    changes: Object.fromEntries(listed.map(({ field, from, to }) => [CHANGED_AS[field] ?? field, { from, to }])),
  }
}
