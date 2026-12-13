import { describe, expect, it } from 'vitest'
import { detectEmployeeColumns } from '../column-detector'

describe('detectEmployeeColumns', () => {
  it('reads a Swedish payroll export header by header', () => {
    const cols = detectEmployeeColumns([
      'Anställningsnummer', 'Förnamn', 'Efternamn', 'Personnummer', 'Anställningsdatum',
      'Sysselsättningsgrad', 'Månadslön', 'Skattetabell', 'Kolumn', 'Clearingnummer', 'Kontonummer',
      'E-postadress', 'Telefon', 'Adress', 'Postnummer', 'Ort', 'Personalkategori',
    ])
    expect(cols).toMatchObject({
      employee_number_col: 0,
      first_name_col: 1,
      last_name_col: 2,
      personnummer_col: 3,
      employment_start_col: 4,
      employment_degree_col: 5,
      monthly_salary_col: 6,
      tax_table_col: 7,
      tax_column_col: 8,
      clearing_number_col: 9,
      bank_account_col: 10,
      email_col: 11,
      phone_col: 12,
      address_line1_col: 13,
      postal_code_col: 14,
      city_col: 15,
      personnel_category_col: 16,
      full_name_col: null,
    })
    expect(cols.confidence).toBe(1)
  })

  it('takes one combined name column only when neither half is there', () => {
    expect(detectEmployeeColumns(['Namn', 'Personnummer']).full_name_col).toBe(0)
    expect(detectEmployeeColumns(['Förnamn', 'Namn', 'Personnummer']).full_name_col).toBeNull()
  })

  it('keeps the cutover columns apart from the register columns of the same words', () => {
    const cols = detectEmployeeColumns([
      'Namn', 'Personnummer', 'Semesterdagar', 'Kvarvarande semesterdagar', 'Ingående bruttolön', 'Ingående skatt', 'Brytdatum',
    ])
    expect(cols.vacation_days_col).toBe(2)
    expect(cols.vacation_paid_days_remaining_col).toBe(3)
    expect(cols.ytd_gross_col).toBe(4)
    expect(cols.ytd_tax_col).toBe(5)
    expect(cols.cutover_date_col).toBe(6)
  })

  it('has no confidence without a personnummer column, so the user maps the file', () => {
    expect(detectEmployeeColumns(['Förnamn', 'Efternamn', 'Månadslön']).confidence).toBe(0)
  })
})
