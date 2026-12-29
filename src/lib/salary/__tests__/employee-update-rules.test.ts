/**
 * validateEmployeeUpdate: the merged-state rules every employee update door
 * runs (dashboard PATCH, v1 PATCH, MCP staging + executor). #3008 made null
 * a legal "clear this" value on update, so the invariants that span a cleared
 * field and a stored one are pinned here on the merged row.
 */
import { describe, expect, it } from 'vitest'
import {
  EMPLOYEE_SAMMALONEREGELN_DEGREE_CHANGED,
  HOURLY_RATE_REQUIRED,
  MONTHLY_SALARY_REQUIRED,
  SAMMALONEREGELN_DEGREE_CHANGED,
  sammaloneregelnDegreeChange,
  TAX_TABLE_REQUIRED,
  VACATION_DAYS_MINIMUM,
  VAXA_START_REQUIRED,
  validateEmployeeUpdate,
} from '../employee-update-rules'
import { JAMKNING_END_REQUIRED } from '../jamkning-rules'
import { EXTRA_TAX_ONE_FORM } from '../extra-tax'
import { FORA_FOK_EMPLOYEE_ONLY, FORA_FOK_START_REQUIRED } from '../fora/markup'
import { BANK_ISSUE_MESSAGES_SV } from '@/lib/payments/bank-account'
import { getErrorEntry } from '@/lib/errors/structured-errors'

const VALID_ROW = {
  salary_type: 'monthly',
  monthly_salary: 35000,
  hourly_rate: null,
  f_skatt_status: 'a_skatt',
  is_sidoinkomst: false,
  tax_table_number: 33,
  employment_start: '2024-01-15',
  employment_end: '2026-06-30',
  vaxa_stod_eligible: false,
  vaxa_stod_start: null,
  vaxa_stod_end: null,
  jamkning_percentage: null,
  jamkning_valid_from: null,
  jamkning_valid_to: null,
  clearing_number: '6000',
  bank_account_number: '12345678',
  email: 'anna@example.test',
}

describe('validateEmployeeUpdate', () => {
  it('lets a stored slutdatum be cleared (the #3008 case)', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { employment_end: null })).toEqual([])
  })

  it('needs no tax table while the pay is idrottsersättning, and again once it is not', () => {
    const row = { ...VALID_ROW, tax_table_number: null }
    expect(validateEmployeeUpdate(row, { sports_compensation: true })).toEqual([])
    expect(validateEmployeeUpdate({ ...row, sports_compensation: true }, { sports_compensation: false })).toEqual([
      { field: 'tax_table_number', message: TAX_TABLE_REQUIRED },
    ])
  })

  it('checks the A1 certificate on the row as it will be, and only when a date is sent', () => {
    const certified = { ...VALID_ROW, foreign_social_insurance_from: '2026-01-01', foreign_social_insurance_to: '2026-12-31' }
    const fields = (row: Record<string, unknown>, patch: Record<string, unknown>) => validateEmployeeUpdate(row, patch).map((i) => i.field)
    expect(fields(certified, { foreign_social_insurance_to: '2027-12-31' })).toEqual([])
    expect(fields(certified, { foreign_social_insurance_from: null, foreign_social_insurance_to: null })).toEqual([])
    expect(fields(certified, { foreign_social_insurance_to: null })).toEqual(['foreign_social_insurance_to'])
    expect(fields(certified, { foreign_social_insurance_to: '2025-12-31' })).toEqual(['foreign_social_insurance_to'])
    expect(fields(VALID_ROW, { foreign_social_insurance_to: '2026-12-31' })).toEqual(['foreign_social_insurance_from'])
  })

  it('lets optional contact fields be cleared', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { email: null, phone: null, city: null })).toEqual([])
  })

  it('treats an undefined value as an absent key, never as a clear', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { monthly_salary: undefined })).toEqual([])
  })

  it('refuses clearing the monthly salary of a monthly employee', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { monthly_salary: null })).toEqual([
      { field: 'monthly_salary', message: MONTHLY_SALARY_REQUIRED },
    ])
  })

  it('allows clearing the monthly salary when the same patch switches to hourly with a rate', () => {
    expect(
      validateEmployeeUpdate(VALID_ROW, { salary_type: 'hourly', hourly_rate: 250, monthly_salary: null }),
    ).toEqual([])
  })

  it('refuses switching to hourly without a rate on the row', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { salary_type: 'hourly' })).toEqual([
      { field: 'hourly_rate', message: HOURLY_RATE_REQUIRED },
    ])
  })

  it('refuses clearing the tax table of an A-skatt employee without sidoinkomst', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { tax_table_number: null })).toEqual([
      { field: 'tax_table_number', message: TAX_TABLE_REQUIRED },
    ])
  })

  it('allows clearing the tax table together with a switch to F-skatt', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { f_skatt_status: 'f_skatt', tax_table_number: null })).toEqual([])
  })

  it('refuses clearing the Växa-stöd start while the stored flag is on', () => {
    const row = { ...VALID_ROW, vaxa_stod_eligible: true, vaxa_stod_start: '2026-01-01' }
    expect(validateEmployeeUpdate(row, { vaxa_stod_start: null })).toEqual([
      { field: 'vaxa_stod_start', message: VAXA_START_REQUIRED },
    ])
  })

  it('allows clearing the Växa-stöd dates together with turning the flag off', () => {
    const row = { ...VALID_ROW, vaxa_stod_eligible: true, vaxa_stod_start: '2026-01-01', vaxa_stod_end: '2026-12-31' }
    expect(
      validateEmployeeUpdate(row, { vaxa_stod_eligible: false, vaxa_stod_start: null, vaxa_stod_end: null }),
    ).toEqual([])
  })

  it('checks jämkning only when the patch names a jämkning key (#2058 touched gate)', () => {
    const legacy = { ...VALID_ROW, jamkning_percentage: 15, jamkning_valid_from: '2026-01-01', jamkning_valid_to: null }
    expect(validateEmployeeUpdate(legacy, { employment_end: null })).toEqual([])
    expect(validateEmployeeUpdate(legacy, { jamkning_percentage: 20 })).toEqual([
      { field: 'jamkning_valid_to', message: JAMKNING_END_REQUIRED },
    ])
  })

  it('allows clearing both bank fields', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { clearing_number: null, bank_account_number: null })).toEqual([])
  })

  it('refuses clearing only one of the bank fields (both-or-neither)', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { clearing_number: null })).toEqual([
      { field: 'clearing_number', message: BANK_ISSUE_MESSAGES_SV.clearing_required },
    ])
  })

  it('leaves legacy free-text bank data alone when the patch does not change it', () => {
    const legacy = { ...VALID_ROW, clearing_number: 'Swedbank', bank_account_number: null }
    expect(validateEmployeeUpdate(legacy, { employment_end: null })).toEqual([])
  })

  it('returns every issue in a stable order', () => {
    const row = { ...VALID_ROW, vaxa_stod_eligible: true, vaxa_stod_start: '2026-01-01' }
    const issues = validateEmployeeUpdate(row, {
      monthly_salary: null,
      tax_table_number: null,
      vaxa_stod_start: null,
      bank_account_number: null,
    })
    expect(issues.map((i) => i.field)).toEqual([
      'monthly_salary',
      'tax_table_number',
      'vaxa_stod_start',
      'bank_account_number',
    ])
  })
})

describe('validateEmployeeUpdate: vacation days (agent feedback seq 828138)', () => {
  const ROW = { ...VALID_ROW, vacation_rule: 'procentregeln', vacation_days_per_year: 25 }

  it('lets an employee on vacation_rule none drop to 0 days', () => {
    expect(validateEmployeeUpdate({ ...ROW, vacation_rule: 'none' }, { vacation_days_per_year: 0 })).toEqual([])
  })

  it('lets the same patch switch to none and set 0 days', () => {
    expect(validateEmployeeUpdate(ROW, { vacation_rule: 'none', vacation_days_per_year: 0 })).toEqual([])
  })

  it('refuses fewer than 25 days for an employee under another rule', () => {
    expect(validateEmployeeUpdate(ROW, { vacation_days_per_year: 20 })).toEqual([
      { field: 'vacation_days_per_year', message: VACATION_DAYS_MINIMUM },
    ])
  })

  it('refuses leaving none while 0 days are stored', () => {
    expect(
      validateEmployeeUpdate({ ...ROW, vacation_rule: 'none', vacation_days_per_year: 0 }, { vacation_rule: 'procentregeln' }),
    ).toEqual([{ field: 'vacation_days_per_year', message: VACATION_DAYS_MINIMUM }])
  })

  it('does not block an unrelated edit', () => {
    expect(validateEmployeeUpdate({ ...ROW, vacation_days_per_year: 20 }, { email: 'x@example.test' })).toEqual([])
  })
})

describe('validateEmployeeUpdate: förhöjt skatteavdrag', () => {
  it('refuses a percentage sent while kronor are stored', () => {
    expect(validateEmployeeUpdate({ ...VALID_ROW, extra_tax_amount: 500 }, { extra_tax_percentage: 45 })).toEqual([
      { field: 'extra_tax_percentage', message: EXTRA_TAX_ONE_FORM },
    ])
  })

  it('accepts switching the form in one patch', () => {
    expect(
      validateEmployeeUpdate({ ...VALID_ROW, extra_tax_amount: 500 }, { extra_tax_amount: null, extra_tax_percentage: 45 }),
    ).toEqual([])
  })

  it('does not look at the extra tax on an unrelated edit', () => {
    expect(validateEmployeeUpdate({ ...VALID_ROW, extra_tax_amount: 500 }, { email: 'a@b.se' })).toEqual([])
  })
})

/**
 * Semesterlagen 16 § andra stycket 3-4: procentregeln applies to an employee
 * whose sysselsättningsgrad varied in the intjänandeår or changed before the
 * semestertillfälle. A changed employment_degree on a sammalöneregeln row
 * needs the switch to procentregeln (16 § första stycket) or the
 * kollektivavtal confirmation (2 a § andra stycket) in the same update (#31).
 */
describe('validateEmployeeUpdate: Fora code', () => {
  const CODED = { ...VALID_ROW, employment_type: 'employee', fora_fok_id: 'FOK306834', fora_fok_start_date: '2024-01-01' }

  it('sets and clears a code with its start date', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { fora_fok_id: 'FOK306834', fora_fok_start_date: '2024-01-01' })).toEqual([])
    expect(validateEmployeeUpdate(CODED, { fora_fok_id: null, fora_fok_start_date: null })).toEqual([])
    expect(validateEmployeeUpdate(CODED, { fora_fok_id: 'FOK301123' })).toEqual([])
  })

  it('refuses clearing the start date of a stored code', () => {
    expect(validateEmployeeUpdate(CODED, { fora_fok_start_date: null })).toEqual([
      { field: 'fora_fok_start_date', message: FORA_FOK_START_REQUIRED },
    ])
  })

  it('refuses turning a coded employee into an owner unless the code goes too', () => {
    expect(validateEmployeeUpdate(CODED, { employment_type: 'company_owner' })).toEqual([
      { field: 'fora_fok_id', message: FORA_FOK_EMPLOYEE_ONLY },
    ])
    expect(validateEmployeeUpdate(CODED, { employment_type: 'company_owner', fora_fok_id: null, fora_fok_start_date: null })).toEqual([])
  })

  it('leaves a stored row alone on unrelated edits', () => {
    expect(validateEmployeeUpdate({ ...VALID_ROW, fora_fok_id: 'FOK306834', fora_fok_start_date: null }, { phone: '070' })).toEqual([])
  })
})

describe('validateEmployeeUpdate: sammalöneregeln and a changed employment degree', () => {
  const SAMMALONE = { ...VALID_ROW, vacation_rule: 'sammaloneregeln', employment_degree: 100, workdays_per_week: 5, hours_per_week: 40 }
  const REFUSAL = {
    field: 'vacation_rule',
    message: SAMMALONEREGELN_DEGREE_CHANGED,
    code: EMPLOYEE_SAMMALONEREGELN_DEGREE_CHANGED,
  }

  it('refuses a changed degree that keeps sammalöneregeln', () => {
    expect(validateEmployeeUpdate(SAMMALONE, { employment_degree: 80 })).toEqual([REFUSAL])
  })

  it('lets the same update switch to procentregeln', () => {
    expect(validateEmployeeUpdate(SAMMALONE, { employment_degree: 80, vacation_rule: 'procentregeln' })).toEqual([])
  })

  it('lets the change through on a kollektivavtal confirmation', () => {
    expect(
      validateEmployeeUpdate(SAMMALONE, { employment_degree: 80 }, { sammaloneregelnKollektivavtal: true }),
    ).toEqual([])
  })

  it('does not fire on a degree sent unchanged (the dashboard form always sends it)', () => {
    expect(validateEmployeeUpdate(SAMMALONE, { employment_degree: 100, phone: '0700000000' })).toEqual([])
  })

  it('compares the stored numeric as a number', () => {
    expect(validateEmployeeUpdate({ ...SAMMALONE, employment_degree: '100' }, { employment_degree: 100 })).toEqual([])
  })

  it('does not fire on a schedule change alone: workdays and hours are not the sysselsättningsgrad', () => {
    expect(validateEmployeeUpdate(SAMMALONE, { workdays_per_week: 4, hours_per_week: 32 })).toEqual([])
  })

  it('does not fire for an employee on procentregeln', () => {
    expect(validateEmployeeUpdate({ ...SAMMALONE, vacation_rule: 'procentregeln' }, { employment_degree: 50 })).toEqual([])
  })

  it('refuses moving to sammalöneregeln in the same update that changes the degree', () => {
    expect(
      validateEmployeeUpdate({ ...SAMMALONE, vacation_rule: 'procentregeln' }, { employment_degree: 50, vacation_rule: 'sammaloneregeln' }),
    ).toEqual([REFUSAL])
  })

  it('is reported beside other issues as one more validation issue', () => {
    expect(validateEmployeeUpdate(SAMMALONE, { employment_degree: 80, monthly_salary: null })).toEqual([
      { field: 'monthly_salary', message: MONTHLY_SALARY_REQUIRED },
      REFUSAL,
    ])
  })

  it('names the change it would keep', () => {
    expect(sammaloneregelnDegreeChange(SAMMALONE, { employment_degree: 75 })).toEqual({ from: 100, to: 75 })
    expect(sammaloneregelnDegreeChange(SAMMALONE, { employment_degree: 75, vacation_rule: 'none' })).toBeNull()
    expect(sammaloneregelnDegreeChange(SAMMALONE, {})).toBeNull()
  })

  it('says the same as the registered error code', () => {
    const entry = getErrorEntry(EMPLOYEE_SAMMALONEREGELN_DEGREE_CHANGED)
    expect(entry?.httpStatus).toBe(400)
    expect(entry?.message_sv).toBe(`${SAMMALONEREGELN_DEGREE_CHANGED}.`)
    expect(entry?.message_en).toContain('sammaloneregeln_kollektivavtal_confirmed')
  })
})

describe('validateEmployeeUpdate: the tjänsteställe answer (AGI fält 245, 246)', () => {
  const answered = { ...VALID_ROW, workplace_street: 'Storgatan 1', workplace_city: 'Sundsvall', workplace_several: false }

  it('takes an address with its ort, several tjänsteställen, or the answer taken back', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { workplace_street: 'Storgatan 1', workplace_city: 'Sundsvall' })).toEqual([])
    expect(validateEmployeeUpdate(answered, { workplace_several: true, workplace_street: null, workplace_city: null })).toEqual([])
    expect(validateEmployeeUpdate(answered, { workplace_street: null, workplace_city: null })).toEqual([])
  })

  it('refuses a row that would hold half an address, or an address next to several', () => {
    expect(validateEmployeeUpdate(VALID_ROW, { workplace_street: 'Storgatan 1' })).toEqual([
      { field: 'workplace_city', message: 'Ange både arbetsplatsens gatuadress och ort, eller inget av dem' },
    ])
    expect(validateEmployeeUpdate(answered, { workplace_city: null })).toEqual([
      { field: 'workplace_city', message: 'Ange både arbetsplatsens gatuadress och ort, eller inget av dem' },
    ])
    expect(validateEmployeeUpdate(answered, { workplace_several: true })).toEqual([
      { field: 'workplace_street', message: 'Med flera tjänsteställen lämnas arbetsplatsens adress tom' },
    ])
  })

  it('leaves an unrelated edit of a row alone', () => {
    expect(validateEmployeeUpdate({ ...VALID_ROW, workplace_street: 'Storgatan 1', workplace_city: null }, { email: null })).toEqual([])
  })
})
