import { describe, expect, it } from 'vitest'
import { CreateEmployeeSchema } from '@/lib/api/schemas'
import { ACCOUNT_FIELDS } from '@/lib/pending-operations/employee-account'
import { EMPLOYEE_DEFAULTS, STAGED_TERMS, statedEmployeeTerms } from '../employee-terms'

/** Stated by gnubok_create_employee for everyone. */
const ALWAYS = [
  'first_name', 'last_name', 'personnummer', 'employment_type', 'personnel_category', 'employment_start',
  'salary_type', 'monthly_salary', 'hourly_rate', 'tax_table_number', 'tax_column',
]

/** Left to the card in the app: the account to pay to, how to reach the person, and what says nothing of the pay. */
const ON_THE_CARD = [
  ...ACCOUNT_FIELDS, 'email', 'phone', 'address_line1', 'postal_code', 'city', 'employee_number',
  'fora_fok_id', 'fora_fok_start_date', 'workplace_street', 'workplace_city', 'workplace_several', 'arbetsstallenummer', 'default_dimensions',
]

describe('what the staged preview of a new employee states', () => {
  it('is decided for every field of the form', () => {
    expect([...ALWAYS, ...ON_THE_CARD, ...STAGED_TERMS].sort()).toEqual(Object.keys(CreateEmployeeSchema.shape).sort())
  })

  it('names what differs from the register, and nothing for a full-time employee on its defaults', () => {
    expect(statedEmployeeTerms({ ...EMPLOYEE_DEFAULTS, regional_support: false, employment_end: undefined, jamkning_percentage: null })).toEqual({})
    expect(statedEmployeeTerms({ ...EMPLOYEE_DEFAULTS, employment_degree: 50, f_skatt_status: 'f_skatt', is_sidoinkomst: true, jamkning_percentage: 0 })).toEqual({
      employment_degree: 50,
      f_skatt_status: 'f_skatt',
      is_sidoinkomst: true,
      jamkning_percentage: 0,
    })
  })
})
