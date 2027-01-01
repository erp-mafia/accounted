/**
 * An employee's skattetabell number that was the kommun's last year and is
 * not this year's. Vallentuna went from table 32 to 31 and Gnesta from 33 to
 * 34 at the turn of 2027; Stockholm kept 31.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logger'
import { clearKommunTables, kommunTableNumbers, normalizeKommunName } from '../kommun-tables'
import { lastYearsTaxTables, lastYearsTaxTableWarning, type TaxTableEmployee } from '../last-years-tax-table'
import { runSalaryCalculation } from '../run-calculation'
import { clearTaxTableCache } from '../tax-tables'
import { FALLBACK_TAX_TABLES } from '../tax-tables-fallback'
import { createPayrollFakeDb } from './payroll-fake-db'
import { draftRun, employee, PAYROLL_CONFIG_2026, rosterRow, skatteverketFetch } from './payroll-fixtures'

/** The kommun rates of two years as Skatteverket's open data gives them: names in capitals, one row per församling. */
const KOMMUN_RATES: Record<string, Array<[kommun: string, rate: string]>> = {
  '2026': [['VALLENTUNA', '31.522'], ['GNESTA', '33.242'], ['STOCKHOLM', '30.62'], ['STOCKHOLM', '30.62']],
  '2027': [['VALLENTUNA', '31.373'], ['GNESTA', '33.943'], ['STOCKHOLM', '30.58']],
}

const asked: string[] = []

/** Skatteverket's two datasets: the kommun rates (which carry no tabellnr) from above, the tables from the bundle. */
function openData(url: string | URL): Promise<Response> {
  const params = new URL(String(url)).searchParams
  if (params.has('tabellnr')) return skatteverketFetch(url)
  const year = params.get('år') ?? ''
  asked.push(year)
  const results = (KOMMUN_RATES[year] ?? []).map(([kommun, rate]) => ({ kommun, 'summa, exkl. kyrkoavgift': rate }))
  return Promise.resolve(new Response(JSON.stringify({ results, resultCount: results.length }), { status: 200 }))
}

const person = (over: Partial<TaxTableEmployee>): TaxTableEmployee => ({
  first_name: 'Ada',
  last_name: 'Testsson',
  f_skatt_status: 'a_skatt',
  is_sidoinkomst: false,
  sports_compensation: false,
  tax_municipality: 'Vallentuna',
  tax_table_number: 32,
  jamkning_percentage: null,
  jamkning_valid_from: null,
  jamkning_valid_to: null,
  ...over,
})

beforeEach(() => {
  clearKommunTables()
  clearTaxTableCache()
  asked.length = 0
  vi.stubGlobal('fetch', vi.fn(openData))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('lastYearsTaxTables', () => {
  it('finds the number that was the kommun\'s last year, higher or lower this year, however the kommun is written', async () => {
    const found = await lastYearsTaxTables(
      [
        person({}),
        person({ first_name: 'Bo', tax_municipality: ' gnesta  kommun', tax_table_number: 33 }),
        person({ first_name: 'Cia', tax_municipality: 'Stockholm', tax_table_number: 31 }),
      ],
      '2027-02-25',
    )
    expect(found).toEqual([
      { name: 'Ada Testsson', kommun: 'Vallentuna', onFile: 32, thisYear: 31 },
      { name: 'Bo Testsson', kommun: 'gnesta  kommun', onFile: 33, thisYear: 34 },
    ])
  })

  it('leaves a number alone that is this year\'s, or was not last year\'s either', async () => {
    // 33 in Vallentuna: chosen for the person (a church fee), not the kommun's in any of the two years.
    expect(await lastYearsTaxTables([person({ tax_table_number: 31 }), person({ tax_table_number: 33 })], '2027-02-25')).toEqual([])
  })

  it('asks for last year only when a number differs this year, and for nothing when no tax is read from a table', async () => {
    await lastYearsTaxTables([person({ tax_table_number: 31 })], '2027-02-25')
    expect(asked).toEqual(['2027'])

    asked.length = 0
    const untouched = [
      person({ f_skatt_status: 'f_skatt' }),
      person({ is_sidoinkomst: true }),
      person({ sports_compensation: true }),
      person({ tax_municipality: null }),
      person({ tax_municipality: '  ' }),
      person({ tax_table_number: null }),
      person({ jamkning_percentage: 20, jamkning_valid_from: '2027-01-01', jamkning_valid_to: '2027-12-31' }),
    ]
    expect(await lastYearsTaxTables(untouched, '2027-02-25')).toEqual([])
    expect(asked).toEqual([])
  })

  it('counts FA-skatt with a number on file, which is withheld by the table too', async () => {
    const found = await lastYearsTaxTables([person({ f_skatt_status: 'fa_skatt' })], '2027-02-25')
    expect(found).toEqual([{ name: 'Ada Testsson', kommun: 'Vallentuna', onFile: 32, thisYear: 31 }])
    expect(await lastYearsTaxTables([person({ f_skatt_status: 'fa_skatt', is_sidoinkomst: true })], '2027-02-25')).toEqual([])
  })

  it('reads the table again once a jämkning has run out', async () => {
    const expired = person({ jamkning_percentage: 20, jamkning_valid_from: '2026-01-01', jamkning_valid_to: '2026-12-31' })
    expect(await lastYearsTaxTables([expired], '2027-02-25')).toHaveLength(1)
  })

  it('says nothing about a kommun Skatteverket does not list, or a year it has not published', async () => {
    expect(await lastYearsTaxTables([person({ tax_municipality: 'Utomlands' })], '2027-02-25')).toEqual([])
    expect(await lastYearsTaxTables([person({})], '2028-01-25')).toEqual([])
    // Not published yet is not kept: the next run asks again.
    await kommunTableNumbers(2028)
    expect(asked.filter((year) => year === '2028')).toHaveLength(2)
  })

  it('throws when Skatteverket does not answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })))
    await expect(lastYearsTaxTables([person({})], '2027-02-25')).rejects.toThrow()
  })
})

describe('lastYearsTaxTableWarning', () => {
  const found = [{ name: 'Ada Testsson', kommun: 'Vallentuna', onFile: 32, thisYear: 31 }]

  it('names the person, the kommun and both numbers', () => {
    const warning = lastYearsTaxTableWarning(found, '2027-02-25')!
    expect(warning.sv).toContain('2027 än 2026: Ada Testsson (Vallentuna: 31 i stället för 32)')
    expect(warning.en).toContain('2027 than in 2026: Ada Testsson (Vallentuna: 31 instead of 32)')
    expect(warning.sv).not.toContain('januari')
  })

  // The kommun's tables are read without kyrkoavgift, so the number on file can be right.
  it('asks for a look at Skatteverket\'s notice before the number is changed', () => {
    const warning = lastYearsTaxTableWarning(found, '2027-02-25')!
    expect(warning.sv).toContain('Jämför Skattetabell på den anställda med beskedet från Skatteverket, där kyrkoavgift kan ge en annan tabell än kommunens.')
    expect(warning.en).toContain("the notice from Skatteverket, where a church fee can give another table than the municipality's")
  })

  it('says in January that last year\'s table may still be used (SFL 11 kap. 16 §)', () => {
    const warning = lastYearsTaxTableWarning(found, '2027-01-25')!
    expect(warning.sv).toContain('I januari får förra årets tabell fortfarande användas.')
    expect(warning.en).toContain("In January last year's table may still be used.")
  })

  it('is no warning when nobody is found', () => {
    expect(lastYearsTaxTableWarning([], '2027-02-25')).toBeNull()
  })
})

describe('normalizeKommunName', () => {
  it('reads the spellings of a kommun as one', () => {
    expect([' VALLENTUNA', 'Vallentuna kommun', 'vallentuna'].map(normalizeKommunName)).toEqual(['vallentuna', 'vallentuna', 'vallentuna'])
  })
})

describe('the calculation', () => {
  const CO = 'company-tax-table'
  const RUN = 'run-2027-02'
  const calculate = async () => {
    const ada = employee(CO, 'emp-ada', { first_name: 'Ada', tax_municipality: 'Vallentuna', tax_table_number: 32 })
    const db = createPayrollFakeDb({
      salary_payroll_config: [{ ...PAYROLL_CONFIG_2026, config_year: 2027 }],
      company_settings: [],
      salary_runs: [draftRun(CO, RUN, { period_year: 2027, period_month: 2, payment_date: '2027-02-25' })],
      employees: [ada],
      salary_run_employees: [rosterRow(CO, RUN, ada)],
      salary_line_items: [],
      employee_benefits: [],
      employee_recurring_lines: [],
    })
    const result = await runSalaryCalculation({ supabase: db.supabase, companyId: CO, salaryRunId: RUN, log: createLogger('test'), requestId: 'req_table' })
    if (!result.ok) throw new Error(`${result.code}: ${JSON.stringify(result.details)}`)
    return { result, tax: db.rows('salary_run_employees')[0].tax_withheld, numberOnFile: db.rows('employees')[0].tax_table_number }
  }
  const about = (texts: string[]) => texts.filter((text) => text.includes('Vallentuna'))
  const taxOf = (table: number) => FALLBACK_TAX_TABLES[2027][table].find((row) => row[0] <= 30_000 && row[1] >= 30_000)![2]

  it('warns in both languages and withholds by the number on file', async () => {
    const { result, tax, numberOnFile } = await calculate()
    expect(about(result.warnings)).toHaveLength(1)
    expect(about(result.warnings)[0]).toContain('31 i stället för 32')
    expect(about(result.warningsEn ?? [])[0]).toContain('31 instead of 32')
    // 30 000 kr in column 1: table 32, not the 31 the warning names.
    expect(taxOf(31)).not.toBe(taxOf(32))
    expect(tax).toBe(taxOf(32))
    expect(numberOnFile).toBe(32)
  })

  it('calculates the same without a warning when the kommun rates cannot be read', async () => {
    const warned = await calculate()
    clearKommunTables()
    vi.stubGlobal('fetch', vi.fn((url: string | URL) =>
      new URL(String(url)).searchParams.has('tabellnr') ? skatteverketFetch(url) : Promise.resolve(new Response('', { status: 503 })),
    ))
    const { result, tax } = await calculate()
    expect(about(result.warnings)).toEqual([])
    expect(tax).toBe(warned.tax)
  })

  it('waits five seconds at most for kommun rates that never come', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.stubGlobal('fetch', vi.fn((url: string | URL) =>
      new URL(String(url)).searchParams.has('tabellnr') ? skatteverketFetch(url) : new Promise<Response>(() => {}),
    ))
    let done = false
    const calculated = calculate().finally(() => { done = true })
    let seconds = 0
    for (; !done && seconds < 30; seconds += 1) await vi.advanceTimersByTimeAsync(1_000)
    expect(seconds).toBeGreaterThanOrEqual(5)
    expect(seconds).toBeLessThanOrEqual(7)
    expect(about((await calculated).result.warnings)).toEqual([])
  })
})
