// What the approver of a new or a changed employee reads. The two staging
// tools state the register's own fields, which the plain review
// (GenericPreview) shows under their labels once they are laid out here.

type Facts = Record<string, unknown>

// The order a person checks a new employee in: who, the employment, the pay,
// the tax. The database returns a stored preview's keys in an order of its own.
const READING_ORDER = [
  'name',
  'personnummer_masked',
  'employment_type',
  'personnel_category',
  'employment_start',
  'salary_type',
  'monthly_salary',
  'hourly_rate',
  'tax_table_number',
  'tax_column',
]

/** The staged amount of each salary type: beside it, the type itself says nothing more. */
const PAY_OF_TYPE = new Map<unknown, string>([
  ['monthly', 'monthly_salary'],
  ['hourly', 'hourly_rate'],
])

/** gnubok_create_employee's fields, ending with whether there is an account to pay to. */
export function newEmployeeFacts(data: Facts): Facts {
  const { first_name, last_name, bank_details_provided, ...rest } = data
  const facts: Facts = { ...rest, name: [first_name, last_name].filter(Boolean).join(' ') }
  const pay = PAY_OF_TYPE.get(facts.salary_type)
  if (pay && facts[pay] != null) delete facts.salary_type
  return {
    ...Object.fromEntries([...new Set([...READING_ORDER, ...Object.keys(facts)])].map((key) => [key, facts[key]])),
    bank_details_provided,
  }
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
