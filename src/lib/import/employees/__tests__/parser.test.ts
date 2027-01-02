import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as XLSX from 'xlsx'
import { luhnCheckDigit } from '@/lib/bankgiro/luhn'
import { parseEmployeesFile, splitFullName } from '../parser'

// Skatteverket's published test personnummer (scripts/checks/identity-in-tests.mjs).
const ANNA = '199001012385'
const BO = '198406012388'

const NOW = new Date('2026-12-13T12:00:00Z')

function csv(lines: string[]): ArrayBuffer {
  return new TextEncoder().encode(lines.join('\n')).buffer as ArrayBuffer
}

async function parse(lines: string[], options: Parameters<typeof parseEmployeesFile>[3] = {}) {
  return parseEmployeesFile(csv(lines), 'personal.csv', undefined, { now: NOW, ...options })
}

const HEADER = 'Anställningsnummer;Förnamn;Efternamn;Personnummer;Anställningsdatum;Månadslön;Skattetabell;Kommun;Clearingnummer;Kontonummer'

describe('parseEmployeesFile', () => {
  // The brytdatum rule reads the clock (the current or the previous year).
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('turns a row into the Ny anställd payload and lists the fields the file states', async () => {
    const result = await parse([HEADER, `A12;Anna;Andersson;${ANNA};2024-03-01;"35 000,00";33;Uppsala;8327-9;123 456 789`])
    expect(result.rows).toHaveLength(1)
    const row = result.rows[0]
    expect(row.is_valid).toBe(true)
    expect(row.validation_errors).toEqual([])
    expect(row.row_index).toBe(2)
    expect(row.name).toBe('Anna Andersson')
    expect(row.personnummer_masked).toBe('19900101-XXXX')
    expect(row.employee).toMatchObject({
      first_name: 'Anna',
      last_name: 'Andersson',
      personnummer: ANNA,
      employee_number: 'A12',
      employment_start: '2024-03-01',
      salary_type: 'monthly',
      monthly_salary: 35000,
      tax_table_number: 33,
      tax_municipality: 'Uppsala',
      tax_column: 1,
      clearing_number: '83279',
      bank_account_number: '123456789',
      personnel_category: 'tjansteman',
      employment_degree: 100,
    })
    expect(row.stated).toEqual(
      expect.arrayContaining(['first_name', 'last_name', 'employee_number', 'employment_start', 'salary_type', 'monthly_salary', 'tax_table_number', 'clearing_number', 'bank_account_number']),
    )
    // Defaults the file does not state are never written over an existing employee.
    expect(row.stated).not.toContain('employment_degree')
    expect(row.stated).not.toContain('tax_column')
    expect(row.stated).not.toContain('vacation_days_per_year')
    expect(row.opening_balances).toBeNull()
  })

  it('reads a 10-digit personnummer into its century, and an hourly rate as timlön', async () => {
    const result = await parse([
      'Namn;Personnummer;Anställningsdatum;Timlön;Personalkategori;Skattetabell;Kommun',
      `Bo Berg;${BO.slice(2, 8)}-${BO.slice(8)};2025-01-15;185,50;Arbetare;32;Malmö`,
    ])
    const row = result.rows[0]
    expect(row.is_valid).toBe(true)
    expect(row.employee).toMatchObject({
      first_name: 'Bo',
      last_name: 'Berg',
      personnummer: BO,
      salary_type: 'hourly',
      hourly_rate: 185.5,
      personnel_category: 'arbetare',
    })
    expect(row.employee.monthly_salary).toBeUndefined()
  })

  it('refuses a personnummer whose check digit fails without echoing it', async () => {
    const wrong = `${ANNA.slice(0, 11)}9`
    const result = await parse([HEADER, `A1;Anna;Andersson;${wrong};2024-03-01;30000;33;Uppsala;;`])
    const row = result.rows[0]
    expect(row.is_valid).toBe(false)
    expect(row.validation_errors.join(' ')).toContain('kontrollsiffra')
    expect(row.validation_errors.join(' ')).not.toContain(wrong)
  })

  it('names what is missing: the start date, the monthly salary and the tax table', async () => {
    const result = await parse(['Förnamn;Efternamn;Personnummer', `Anna;Andersson;${ANNA}`])
    const errors = result.rows[0].validation_errors.join(' | ')
    expect(result.rows[0].is_valid).toBe(false)
    expect(errors).toContain('Anställningsdatum saknas')
    expect(errors).toContain('Månadslön')
    expect(errors).toContain('Skattetabell')
  })

  it('asks for the kommun beside a tax table, as the Ny anställd form does', async () => {
    const result = await parse(['Förnamn;Efternamn;Personnummer;Anställningsdatum;Månadslön;Skattetabell', `Anna;Andersson;${ANNA};2024-03-01;30000;33`])
    expect(result.rows[0].validation_errors).toEqual(['Kommun: Folkbokföringskommun bör anges för att dokumentera skattetabellens underlag'])
  })

  it('names a value it cannot read with its column', async () => {
    const result = await parse([HEADER, `A1;Anna;Andersson;${ANNA};första mars;30000;33;Uppsala;;`])
    expect(result.rows[0].validation_errors).toContain(
      'Anställningsdatum "första mars" i kolumnen "Anställningsdatum" är inte ett datum (ange ÅÅÅÅ-MM-DD)',
    )
  })

  it('finds the tax table from the kommun when the route has the map', async () => {
    const lines = ['Förnamn;Efternamn;Personnummer;Anställningsdatum;Månadslön;Kommun', `Anna;Andersson;${ANNA};2024-03-01;30000;Uppsala kommun`]
    const withMap = await parse(lines, { kommunTableByName: new Map([['uppsala', 33]]) })
    expect(withMap.rows[0].employee.tax_table_number).toBe(33)
    expect(withMap.rows[0].stated).toContain('tax_table_number')

    const unmapped = await parse(lines, { kommunTableByName: new Map() })
    expect(unmapped.rows[0].employee.tax_table_number).toBeUndefined()
    expect(unmapped.notices).toContainEqual({ code: 'employees_kommun_unmapped', severity: 'notice', params: { count: 1 } })
  })

  it('carries only the saldon the row gives, and asks for the brytdatum', async () => {
    const header = 'Förnamn;Efternamn;Personnummer;Anställningsdatum;Månadslön;Skattetabell;Kommun;Ingående bruttolön;Kvarvarande semesterdagar;Brytdatum'
    const result = await parse([
      header,
      `Anna;Andersson;${ANNA};2024-03-01;30000;33;Uppsala;"120 000";12;2026-12-01`,
      `Bo;Berg;${BO};2024-03-01;30000;33;Uppsala;5000;;`,
    ])
    expect(result.rows[0].is_valid).toBe(true)
    expect(result.rows[0].opening_balances).toEqual({
      cutover_date: '2026-12-01',
      ytd_gross: 120000,
      vacation_paid_days_remaining: 12,
    })
    expect(result.rows[1].is_valid).toBe(false)
    expect(result.rows[1].validation_errors).toContain('Brytdatum saknas för de ingående saldona')
    expect(result.notices).toContainEqual({ code: 'employees_opening_balances_detected', severity: 'info', params: { count: 2 } })
  })

  it('skips a blank row and refuses an unknown personnel category', async () => {
    const result = await parse([
      'Förnamn;Efternamn;Personnummer;Anställningsdatum;Månadslön;Kategori',
      ';;;;;',
      `Anna;Andersson;${ANNA};2024-03-01;30000;Chef`,
    ])
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0].row_index).toBe(3)
    expect(result.rows[0].validation_errors[0]).toContain('Okänd personalkategori "Chef"')
  })

  describe('the tax column of a file that names none', () => {
    const COLUMNLESS = 'Förnamn;Efternamn;Personnummer;Anställningsdatum;Månadslön;Skattetabell;Kommun'
    const line = (pnr: string) => `Anna;Andersson;${pnr};2024-03-01;30000;33;Uppsala`
    /** A number that passes its check digit, built here so that none is written in the file. */
    const bornIn = (year: number) => {
      const digits = `${year}0615238`
      return digits + luhnCheckDigit(digits.slice(2))
    }

    it('is 3 for pay to a person who had turned the age limit when the year began, and the review says so', async () => {
      const result = await parse([COLUMNLESS, line(bornIn(1959)), line(bornIn(1960))])
      expect(result.rows.map((r) => r.validation_errors)).toEqual([[], []])
      expect(result.rows.map((r) => r.employee.tax_column)).toEqual([3, 1])
      expect(result.notices).toEqual([{ code: 'employees_tax_column_senior', severity: 'action', params: { count: 1, age: 66 } }])
      expect(result.warnings).toHaveLength(1)
      // Derived, not stated: an update never writes it over a saved column.
      expect(result.rows[0].stated).not.toContain('tax_column')
    })

    it('follows the age limit of the income year', async () => {
      const in2027 = { now: new Date('2027-01-15T12:00:00Z') }
      const result = await parse([COLUMNLESS, line(bornIn(1959)), line(bornIn(1960))], in2027)
      expect(result.rows.map((r) => r.employee.tax_column)).toEqual([3, 1])
      expect(result.notices).toContainEqual({ code: 'employees_tax_column_senior', severity: 'action', params: { count: 1, age: 67 } })
    })

    it('is the one the file names, whatever the age', async () => {
      const result = await parse([`${COLUMNLESS};Skattekolumn`, `${line(bornIn(1950))};2`, `${line(bornIn(1951))};1`, `${line(bornIn(1952))};`])
      expect(result.rows.map((r) => r.employee.tax_column)).toEqual([2, 1, 3])
      expect(result.notices).toEqual([{ code: 'employees_tax_column_senior', severity: 'action', params: { count: 1, age: 66 } }])
    })

    it('stays 1 when the personnummer gives no possible birth year, and the review asks for a check', async () => {
      // The check digit does not cover the century, so a mistyped one passes.
      const result = await parse([COLUMNLESS, line(bornIn(2059))])
      expect(result.rows[0].is_valid).toBe(true)
      expect(result.rows[0].employee.tax_column).toBe(1)
      expect(result.notices).toEqual([{ code: 'employees_tax_column_unknown_age', severity: 'action', params: { count: 1 } }])
    })

    it('stays 1 without a personnummer, and the row itself says what is missing', async () => {
      const result = await parse([COLUMNLESS, line('')])
      expect(result.rows[0].employee.tax_column).toBe(1)
      expect(result.rows[0].validation_errors).toContain('Personnummer saknas')
      expect(result.notices).toEqual([])
    })
  })

  it('says so when the file has no personnummer column', async () => {
    const result = await parse(['Förnamn;Efternamn', 'Anna;Andersson'])
    expect(result.notices).toContainEqual({ code: 'employees_no_personnummer_column', severity: 'action' })
    expect(result.rows[0].validation_errors).toContain('Personnummer saknas')
  })
})

describe('splitFullName', () => {
  it('takes the last word as the last name', () => {
    expect(splitFullName('Anna Maria Svensson')).toEqual({ first_name: 'Anna Maria', last_name: 'Svensson' })
    expect(splitFullName('Cher')).toEqual({ first_name: 'Cher', last_name: '' })
    expect(splitFullName('Svensson, Anna Maria')).toEqual({ first_name: 'Anna Maria', last_name: 'Svensson' })
  })
})

describe('number cells in an Excel personnel file', () => {
  it('reads the salary, the ingående saldon and the personnummer a cell holds, not how Excel shows them', async () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ['Förnamn', 'Efternamn', 'Personnummer', 'Anställningsdatum', 'Månadslön', 'Ingående bruttolön'],
      ['Anna', 'Andersson', Number(ANNA), '2024-03-01', 32000, 384000],
    ])
    ws.E2.z = '#,##0'
    ws.F2.z = '#,##0'
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Personal')
    const { rows } = await parseEmployeesFile(
      XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer, 'personal.xlsx', undefined, { now: NOW })
    expect(JSON.stringify(rows[0])).toContain('"monthly_salary":32000')
    expect(JSON.stringify(rows[0])).toContain('"ytd_gross":384000')
    expect(JSON.stringify(rows[0])).toContain(ANNA)
  })
})
