/**
 * The approval card of an employee. A new one read "ingen detaljerad
 * förhandsvisning", and a changed one its name alone: a new bank account for
 * someone's salary was approved without the account on the card.
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { formatCurrency } from '@/lib/utils'
import {
  CreateEmployeeSchema,
  EmploymentTypeSchema,
  FSkattStatusSchema,
  PersonnelCategorySchema,
  SalaryTypeSchema,
  UpdateEmployeeSchema,
  VacationRuleSchema,
} from '@/lib/api/schemas'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'

// The real Swedish strings, so a field without a label really has none.
vi.mock('next-intl', async () => {
  const pending = (await import('@/messages/sv.json')).default.pending as Record<string, unknown>
  const lookup = (key: string): unknown =>
    key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], pending)
  const t = (key: string) => {
    const text = lookup(key)
    return typeof text === 'string' ? text : key
  }
  return {
    useTranslations: () => Object.assign(t, { has: (key: string) => typeof lookup(key) === 'string' }),
    useLocale: () => 'sv',
  }
})

const { OperationPreview } = await import('../OperationPreview')
const { CHANGED_AS, READING_ORDER, newEmployeeFacts } = await import('../employee-facts')
const { EMPLOYEE_DEFAULTS } = await import('@/lib/salary/employee-terms')

/** The card's text, a label and its value beside each other. */
const card = (operation_type: string, preview_data: Record<string, unknown>, params?: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(OperationPreview, { op: { operation_type, preview_data, params }, detail: true }))
    .replace(/<[^>]+>/g, '|')
    .replace(/\|+/g, '|')
    .replace(/\s/g, ' ')

const NONE = 'ingen detaljerad förhandsvisning'
const money = (amount: number) => formatCurrency(amount).replace(/\s/g, ' ')

/** What gnubok_create_employee stages, its keys in the database's order. */
const NEW_EMPLOYEE = {
  last_name: 'Ek',
  first_name: 'Anna',
  tax_column: 1,
  hourly_rate: null,
  salary_type: 'monthly',
  monthly_salary: 32000,
  employment_type: 'employee',
  employment_start: '2026-11-01',
  tax_table_number: 33,
  personnel_category: 'tjansteman',
  personnummer_masked: '19900101-****',
  bank_details_provided: true,
}

/** The form as somebody fills it in. */
const FORM = {
  first_name: 'Anna',
  last_name: 'Ek',
  personnummer: '199001011234',
  employment_start: '2026-11-01',
  monthly_salary: 32000,
  tax_table_number: 33,
  tax_municipality: 'Umeå',
  clearing_number: '6000',
  bank_account_number: '1234567',
}

/** What the tool stages for the approval to save: the whole form, the register's defaults filled in, the personnummer sealed. */
const saved = (over: Record<string, unknown> = {}) => ({
  ...CreateEmployeeSchema.parse(FORM),
  personnummer: undefined,
  personnummer_encrypted: 'c2VhbGVk',
  personnummer_last4: '9876',
  tax_column: 1,
  ...over,
})

describe('the approval card of a new employee', () => {
  it('states who, the employment, the pay, the tax and the account, in that order', () => {
    const html = card('create_employee', NEW_EMPLOYEE)
    expect(html).not.toContain(NONE)
    const facts = [
      'Namn|Anna Ek',
      'Personnummer|19900101-****',
      'Anställd som|Anställd',
      'Personalkategori|Tjänsteman',
      'Anställningsdatum|2026-11-01',
      `Månadslön|${money(32000)}`,
      'Skattetabell|33',
      'Kolumn i skattetabellen|1',
      'Bankuppgifter angivna|Ja',
    ]
    for (const fact of facts) expect(html).toContain(fact)
    expect(facts.map((fact) => html.indexOf(fact))).toEqual(facts.map((fact) => html.indexOf(fact)).sort((a, b) => a - b))
  })

  it('states the pay per hour of an hourly employee as money, and that no account was given', () => {
    const html = card('create_employee', { ...NEW_EMPLOYEE, salary_type: 'hourly', monthly_salary: null, hourly_rate: 185, bank_details_provided: false })
    expect(html).toContain(`Timlön|${money(185)}`)
    expect(html).not.toContain('Månadslön')
    expect(html).toContain('Bankuppgifter angivna|Nej')
  })

  it('states everything the approval saves that the preview left out', () => {
    const html = card('create_employee', NEW_EMPLOYEE, saved({
      employment_degree: 50,
      employment_end: '2027-06-30',
      is_sidoinkomst: true,
      vacation_rule: 'sammaloneregeln',
      semestertillagg_rate: 0.00434,
      vaxa_stod_eligible: true,
      arbetsstallenummer: 12345,
      default_dimensions: { '1': 'SALJ', '6': 'P100' },
    }))
    for (const fact of [
      'Sysselsättningsgrad (%)|50',
      'Slutdatum för anställningen|2027-06-30',
      'Sidoinkomst|Ja',
      'Semesterregel|Sammalöneregeln',
      'Semestertillägg, procentsats|0,434 %',
      'Växa-stöd|Ja',
      'Arbetsställenummer|12345',
      'Standarddimensioner|1: SALJ, 6: P100',
      'Clearingnummer|6000',
      'Kontonummer|1234567',
    ]) expect(html).toContain(fact)
    // The degree stands beside the salary it is a share of.
    expect(html).toContain(`Sysselsättningsgrad (%)|50|Månadslön|${money(32000)}`)
  })

  it('states a side income without a rate of tax: with F-skatt or idrottsersättning none is withheld', () => {
    for (const over of [{ f_skatt_status: 'f_skatt' }, { sports_compensation: true }]) {
      const html = card('create_employee', NEW_EMPLOYEE, saved({ ...over, is_sidoinkomst: true }))
      expect(html).toContain('Sidoinkomst|Ja')
      expect(html).not.toContain('30 %')
    }
  })

  it('leaves out what the register says of everyone, and never the sealed personnummer', () => {
    const html = card('create_employee', NEW_EMPLOYEE, saved())
    for (const label of ['Sysselsättningsgrad', 'Skatteform', 'Sidoinkomst', 'Semester', 'Växa', 'Timmar per vecka', 'Standarddimensioner', 'Bankuppgifter angivna']) {
      expect(html).not.toContain(label)
    }
    expect(html).not.toMatch(/c2VhbGVk|9876/)
  })

  it('takes only fields with a place on it, so the personnummer is only ever the masked one', () => {
    const facts = newEmployeeFacts(NEW_EMPLOYEE, { ...FORM, reason: 'Ny på lagret' })
    expect(Object.keys(facts)).toEqual(READING_ORDER)
    expect(JSON.stringify(facts)).not.toContain(FORM.personnummer)
    expect(facts.personnummer_masked).toBe('19900101-****')
  })

  it('names no column of a tax table where none is used', () => {
    const html = card('create_employee', { ...NEW_EMPLOYEE, tax_table_number: null }, saved({ f_skatt_status: 'f_skatt', tax_table_number: undefined, tax_municipality: undefined }))
    expect(html).toContain('Skatteform|F-skatt')
    expect(html).not.toContain('skattetabell')
  })

  it('has a place for every field of the form, and leaves out only its defaults', () => {
    const placed = new Set(READING_ORDER)
    expect(Object.keys(CreateEmployeeSchema.shape).filter((field) => !['first_name', 'last_name', 'personnummer'].includes(field) && !placed.has(field))).toEqual([])
    const shownAlways = ['employment_type', 'personnel_category', 'salary_type']
    const filledIn = Object.entries(CreateEmployeeSchema.parse(FORM)).filter(([field]) => !(field in FORM) && !shownAlways.includes(field))
    expect(Object.fromEntries(filledIn)).toEqual(EMPLOYEE_DEFAULTS)
  })

  it('says which amount counts when both a monthly and an hourly one are saved', () => {
    const both = card('create_employee', NEW_EMPLOYEE, saved({ salary_type: 'hourly', hourly_rate: 210 }))
    expect(both).toContain('Löneform|Timlön')
    expect(card('create_employee', NEW_EMPLOYEE, saved())).not.toContain('Löneform')
  })

  it('names the salary type when no amount was staged with it', () => {
    expect(card('create_employee', { ...NEW_EMPLOYEE, monthly_salary: null })).toContain('Löneform|Månadslön')
  })
})

describe('the approval card of a changed employee', () => {
  const change = (...changes: Array<{ field: string; from: unknown; to: unknown }>) =>
    card('update_employee', {
      employee_id: '11111111-1111-4111-8111-111111111111',
      employee_name: 'Anna Ek',
      changes,
      bank_details_changed: changes.some(({ field }) => field === 'bank_account_number'),
    })

  it('states the account the salary moves from and to', () => {
    const html = change({ field: 'clearing_number', from: '6000', to: '9999' }, { field: 'bank_account_number', from: '1234567', to: '7654321' })
    expect(html).toContain('Anställd|Anna Ek')
    expect(html).toContain('Bankuppgifter ändras|Ja')
    expect(html).toContain('Clearingnummer|6000| → |9999')
    expect(html).toContain('Kontonummer|1234567| → |7654321')
    expect(html).not.toContain('11111111')
  })

  it('states a raise as money, a rate as a percentage and a code by its word', () => {
    const html = change(
      { field: 'monthly_salary', from: 32000, to: 34000 },
      { field: 'semestertillagg_rate', from: 0.0043, to: 0.008 },
      { field: 'vacation_rule', from: 'procentregeln', to: 'sammaloneregeln' },
    )
    expect(html).toContain(`Månadslön|${money(32000)}| → |${money(34000)}`)
    expect(html).toContain('Semestertillägg, procentsats|0,43 %| → |0,8 %')
    expect(html).toContain('Semesterregel|Procentregeln| → |Sammalöneregeln')
  })

  it('states that an employee is made inactive', () => {
    expect(change({ field: 'is_active', from: true, to: false })).toContain('Aktiv|Ja| → |Nej')
  })

  it('states the cost centre the pay moves from and to, and one that is added', () => {
    expect(change({ field: 'default_dimensions', from: { '1': 'SALJ' }, to: { '1': 'DRIFT' } })).toContain('Standarddimensioner|1: SALJ| → |1: DRIFT')
    expect(change({ field: 'default_dimensions', from: {}, to: { '1': 'DRIFT' } })).toContain('Standarddimensioner|-| → |1: DRIFT')
    expect(change({ field: 'default_dimensions', from: { '1': 'SALJ' }, to: {} })).toContain('Standarddimensioner|1: SALJ| → |-')
  })

  it('states a value that is cleared', () => {
    expect(change({ field: 'employment_end', from: '2026-12-31', to: null })).toContain('Slutdatum för anställningen|2026-12-31| → |-')
  })

  it('has a label in both languages for every field an update can change, and a word for every code', () => {
    for (const messages of [sv, en]) {
      const fields = messages.pending.preview_field as Record<string, string>
      const words = messages.pending.preview_value as Record<string, Record<string, string>>
      const missing = Object.keys(UpdateEmployeeSchema.shape).filter((field) => field !== 'personnummer' && !fields[CHANGED_AS[field] ?? field])
      expect(missing).toEqual([])
      const codes = {
        employment_type: EmploymentTypeSchema.options,
        personnel_category: PersonnelCategorySchema.options,
        salary_type: SalaryTypeSchema.options,
        f_skatt_status: FSkattStatusSchema.options,
        vacation_rule: VacationRuleSchema.options,
      }
      for (const [field, options] of Object.entries(codes)) {
        expect(options.filter((code) => !words[field]?.[code]), field).toEqual([])
      }
    }
  })
})
