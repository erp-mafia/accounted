import { describe, expect, it } from 'vitest'
import { withPickedKommun } from '../picked-kommun'
import type { AnnotatedEmployeeRow } from '../types'

const KOMMUN_ERROR = 'Kommun: Folkbokföringskommun bör anges för att dokumentera skattetabellens underlag'
const TABLE_ERROR = 'Skattetabell: Ange skattetabell för anställda med A-skatt (den följer folkbokföringskommunen)'

function row(overrides: Partial<AnnotatedEmployeeRow> = {}): AnnotatedEmployeeRow {
  return {
    row_index: 2,
    name: 'Anna Andersson',
    personnummer_masked: '19900101-XXXX',
    employee: {
      first_name: 'Anna',
      last_name: 'Andersson',
      // Not a real personnummer: this helper never reads it.
      personnummer: '000000000000',
      employment_type: 'employee',
      personnel_category: 'tjansteman',
      employment_start: '2021-04-01',
      employment_degree: 100,
      hours_per_week: 40,
      workdays_per_week: 5,
      salary_type: 'monthly',
      monthly_salary: 34500,
      tax_column: 1,
      vacation_days_per_year: 25,
    },
    stated: ['first_name', 'last_name', 'employment_start'],
    opening_balances: null,
    is_valid: false,
    validation_errors: [TABLE_ERROR],
    tax_place_errors: [TABLE_ERROR],
    duplicate_match: null,
    ...overrides,
  }
}

describe('withPickedKommun', () => {
  it('sets the kommun and its table when the file has no table, and the row becomes valid', () => {
    const picked = withPickedKommun(row(), 'Gävle', 34)
    expect(picked.employee).toMatchObject({ tax_municipality: 'Gävle', tax_table_number: 34 })
    expect(picked.stated).toEqual(expect.arrayContaining(['tax_municipality', 'tax_table_number']))
    expect(picked.validation_errors).toEqual([])
    expect(picked.is_valid).toBe(true)
    expect(picked.tax_place_errors).toEqual([])
    expect(picked.kommun_table_derived).toBe(true)
  })

  it("keeps the file's own table: the kommun only documents it", () => {
    const fromFile = row({
      employee: { ...row().employee, tax_table_number: 35 },
      stated: ['first_name', 'tax_table_number'],
      validation_errors: [KOMMUN_ERROR],
      tax_place_errors: [KOMMUN_ERROR],
    })
    const picked = withPickedKommun(fromFile, 'Gävle', 34)
    expect(picked.employee.tax_table_number).toBe(35)
    expect(picked.kommun_table_derived).toBe(false)
    expect(picked.is_valid).toBe(true)
    // A second pick still keeps the file's table.
    expect(withPickedKommun(picked, 'Sandviken', 33).employee.tax_table_number).toBe(35)
  })

  it("takes the new kommun's table on a second pick when the first one supplied it", () => {
    const first = withPickedKommun(row(), 'Gävle', 34)
    const second = withPickedKommun(first, 'Sandviken', 33)
    expect(second.employee).toMatchObject({ tax_municipality: 'Sandviken', tax_table_number: 33 })
    expect(second.is_valid).toBe(true)
  })

  it('leaves every other error on the row', () => {
    const other = 'Anställningsdatum saknas'
    const picked = withPickedKommun(row({ validation_errors: [other, TABLE_ERROR] }), 'Gävle', 34)
    expect(picked.validation_errors).toEqual([other])
    expect(picked.is_valid).toBe(false)
  })
})
