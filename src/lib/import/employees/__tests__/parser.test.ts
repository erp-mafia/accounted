import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  })
})
