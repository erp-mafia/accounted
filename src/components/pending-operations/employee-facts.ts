// What the approver of a new or a changed employee reads. The two staging
// tools state the register's own fields, which the plain review
// (GenericPreview) shows under their labels once they are laid out here.

import { ACCOUNT_FIELDS } from '@/lib/pending-operations/employee-account'
import { EMPLOYEE_DEFAULTS, EMPLOYMENT_TERMS, PAY_TERMS } from '@/lib/salary/employee-terms'

type Facts = Record<string, unknown>

/**
 * The order a person checks a new employee in: who, the employment, the pay,
 * the tax, the vacation, what the company claims for them, where to pay, and
 * the rest. What has no place here is not on the card.
 */
export const READING_ORDER: readonly string[] = [
  'name',
  'personnummer_masked',
  'employee_number',
  'employment_type',
  'personnel_category',
  'employment_start',
  ...EMPLOYMENT_TERMS,
  'salary_type',
  'monthly_salary',
  'hourly_rate',
  'tax_table_number',
  'tax_column',
  ...PAY_TERMS,
  'fora_fok_id',
  'fora_fok_start_date',
  ...ACCOUNT_FIELDS,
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

/** The cost centre, project and so on an employee's pay is booked on, as text; null for none. */
function dimensionCodes(bag: unknown): string[] | null {
  const codes = Object.entries((bag ?? {}) as Facts).map(([dimension, code]) => `${dimension}: ${code}`)
  return codes.length > 0 ? codes : null
}

/**
 * A new employee as the approval saves them: gnubok_create_employee stages a
 * part of it as its preview (lib/salary/employee-terms.ts) and all of it as
 * its params. What the register says of everyone is left out. Only fields
 * with a place in the reading order pass, so the personnummer is only ever
 * the masked one.
 */
export function newEmployeeFacts(data: Facts, params?: Facts | null): Facts {
  const { first_name, last_name, default_dimensions: bag, ...saved } = { ...data, ...params }
  const facts: Facts = Object.fromEntries(Object.entries(saved).filter(([key, value]) => EMPLOYEE_DEFAULTS[key] !== value))
  facts.name = [first_name, last_name].filter(Boolean).join(' ')
  facts.default_dimensions = dimensionCodes(bag)
  // One amount says by its name how the salary is set; of two, the type says which one counts.
  const byTheHour = facts.salary_type === 'hourly'
  if (facts[byTheHour ? 'hourly_rate' : 'monthly_salary'] != null && facts[byTheHour ? 'monthly_salary' : 'hourly_rate'] == null) delete facts.salary_type
  // A column of the tax table says nothing where no table is used.
  if (facts.tax_table_number == null) delete facts.tax_column
  // The account itself is stated where there is one to pay to.
  if (facts.bank_account_number) delete facts.bank_details_provided
  return Object.fromEntries(READING_ORDER.map((field) => [field, facts[field]]))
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
  const read = (field: string, value: unknown) => (field === 'default_dimensions' ? dimensionCodes(value) : value)
  return {
    ...data,
    changes: Object.fromEntries(listed.map(({ field, from, to }) => [CHANGED_AS[field] ?? field, { from: read(field, from), to: read(field, to) }])),
  }
}

/** What a salary run takes over of an employee added to it. Paid by the hour, their row in the run holds a monthly salary of 0. */
export function addedToRunFacts(data: Facts): Facts {
  return data.salary_type === 'hourly' ? { ...data, monthly_salary: null } : data
}
