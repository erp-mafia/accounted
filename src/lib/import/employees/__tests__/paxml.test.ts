import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isPaxmlPersonnelFile, isPaxmlPersonnelText, paxmlEmployeeTable, PAXML_EMPLOYEE_HEADERS } from '../paxml'
import { parseEmployeesFile } from '../parser'
import { detectEmployeeColumns } from '../column-detector'

// Skatteverket's published test personnummer (scripts/checks/identity-in-tests.mjs).
const ANNA = '199001012385'
const BO = '198406012388'

const NOW = new Date('2026-12-16T12:00:00Z')
const TODAY = '2026-12-16'

/** A PAXml file as Fortnox Lön writes it: ISO-8859-1 bytes, the encoding its declaration names. */
function paxFile(people: string, encoding: 'latin1' | 'utf8' = 'latin1'): ArrayBuffer {
  const xml = `<?xml version="1.0" encoding="iso-8859-1"?>
<paxml xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.paxml.se/2.0/paxml.xsd">
  <header>
    <version>2.0</version>
    <format>LÖNIN</format>
    <foretagorgnr>165566778899</foretagorgnr>
    <foretagnamn>Testbolaget AB</foretagnamn>
    <programnamn>Fortnox Lön</programnamn>
  </header>
  <personal>${people}
  </personal>
</paxml>`
  const bytes = encoding === 'latin1' ? Uint8Array.from(xml, (ch) => ch.charCodeAt(0)) : new TextEncoder().encode(xml)
  return bytes.buffer as ArrayBuffer
}

const ANNA_PERSON = `
    <person anstid="12" persnr="${ANNA}">
      <fornamn>Anna</fornamn>
      <efternamn>Åström</efternamn>
      <postadress>Storgatan 1</postadress>
      <postnr>802 50</postnr>
      <ort>Gävle</ort>
      <mobiltelefon></mobiltelefon>
      <arbetstelefon>0261234567</arbetstelefon>
      <epostarb>anna@example.se</epostarb>
      <eposthem>anna.hem@example.se</eposthem>
      <personaltyp>TJM</personaltyp>
      <anstform>TV</anstform>
      <bankclearing>8327</bankclearing>
      <bankkonto>91234567897</bankkonto>
      <anstdatum>2021-04-01</anstdatum>
      <lonform>MÅN</lonform>
      <manlon>34500.00</manlon>
      <skattetabell>34.00</skattetabell>
      <skattekolumn>1</skattekolumn>
    </person>`

const BO_PERSON = `
    <person anstid="15" persnr="${BO}">
      <fornamn>Bo</fornamn>
      <efternamn>Berg</efternamn>
      <personaltyp>ARB</personaltyp>
      <bankclearing>6000</bankclearing>
      <bankkonto>123456789</bankkonto>
      <anstdatum>2023-06-12</anstdatum>
      <lonform>TIM</lonform>
      <timlon>182.50</timlon>
    </person>`

describe('paxmlEmployeeTable', () => {
  it('turns each person into a row under headers the column detector knows', () => {
    const table = paxmlEmployeeTable(paxFile(ANNA_PERSON + BO_PERSON), TODAY)
    expect(table.ended).toBe(0)
    expect(table.rawData[0]).toEqual([...PAXML_EMPLOYEE_HEADERS])
    const byHeader = (row: string[]) => Object.fromEntries(PAXML_EMPLOYEE_HEADERS.map((h, i) => [h, row[i]]))
    expect(byHeader(table.rawData[1])).toEqual({
      Anställningsnummer: '12',
      Personnummer: ANNA,
      Förnamn: 'Anna',
      Efternamn: 'Åström',
      Personalkategori: 'tjänsteman',
      Anställningsdatum: '2021-04-01',
      Slutdatum: '',
      Löneform: 'månadslön',
      Månadslön: '34500,00',
      Timlön: '',
      Skattetabell: '34',
      Skattekolumn: '1',
      // Fortnox's "8327" and "9" + account: the Swedbank clearing put back together.
      Clearingnummer: '83279',
      Kontonummer: '1234567897',
      'E-post': 'anna@example.se',
      Telefon: '0261234567',
      Adress: 'Storgatan 1',
      Postnummer: '802 50',
      Ort: 'Gävle',
    })
    expect(byHeader(table.rawData[2])).toMatchObject({
      Personalkategori: 'arbetare',
      Löneform: 'timlön',
      Timlön: '182,50',
      Skattetabell: '',
      Clearingnummer: '6000',
      Kontonummer: '123456789',
    })
  })

  it('maps every header onto its own employee field', () => {
    const columns = detectEmployeeColumns([...PAXML_EMPLOYEE_HEADERS])
    const index = (header: string) => PAXML_EMPLOYEE_HEADERS.indexOf(header as (typeof PAXML_EMPLOYEE_HEADERS)[number])
    expect(columns).toMatchObject({
      employee_number_col: index('Anställningsnummer'),
      personnummer_col: index('Personnummer'),
      first_name_col: index('Förnamn'),
      last_name_col: index('Efternamn'),
      personnel_category_col: index('Personalkategori'),
      employment_start_col: index('Anställningsdatum'),
      employment_end_col: index('Slutdatum'),
      salary_type_col: index('Löneform'),
      monthly_salary_col: index('Månadslön'),
      hourly_rate_col: index('Timlön'),
      tax_table_col: index('Skattetabell'),
      tax_column_col: index('Skattekolumn'),
      clearing_number_col: index('Clearingnummer'),
      bank_account_col: index('Kontonummer'),
      email_col: index('E-post'),
      phone_col: index('Telefon'),
      address_line1_col: index('Adress'),
      postal_code_col: index('Postnummer'),
      city_col: index('Ort'),
      full_name_col: null,
      municipality_col: null,
    })
  })

  it('leaves out a person whose avgdatum has passed, and keeps one leaving later or today', () => {
    const left = ANNA_PERSON.replace('</anstdatum>', '</anstdatum>\n      <avgdatum>2026-11-30</avgdatum>')
    const leaving = BO_PERSON.replace('</anstdatum>', `</anstdatum>\n      <avgdatum>${TODAY}</avgdatum>`)
    const table = paxmlEmployeeTable(paxFile(left + leaving), TODAY)
    expect(table.ended).toBe(1)
    expect(table.rawData).toHaveLength(2)
    expect(table.rawData[1][1]).toBe(BO)
    expect(table.rawData[1][PAXML_EMPLOYEE_HEADERS.indexOf('Slutdatum')]).toBe(TODAY)
  })

  it('splits a Swedbank clearing back only when both check digits prove it', () => {
    // The last digit of the account broken: the account no longer passes, so nothing is moved.
    const broken = ANNA_PERSON.replace('91234567897', '91234567890')
    const table = paxmlEmployeeTable(paxFile(broken), TODAY)
    expect(table.rawData[1][PAXML_EMPLOYEE_HEADERS.indexOf('Clearingnummer')]).toBe('8327')
    expect(table.rawData[1][PAXML_EMPLOYEE_HEADERS.indexOf('Kontonummer')]).toBe('91234567890')
  })

  it('reads a UTF-8 file as well', () => {
    const table = paxmlEmployeeTable(paxFile(ANNA_PERSON, 'utf8').slice(0), TODAY)
    expect(table.rawData[1][PAXML_EMPLOYEE_HEADERS.indexOf('Efternamn')]).toBe('Åström')
  })
})

describe('isPaxmlPersonnelFile', () => {
  it('claims a PAXml file that lists people by personnummer, under a PAXml name', () => {
    expect(isPaxmlPersonnelFile(paxFile(ANNA_PERSON), 'LONIN (1).pax')).toBe(true)
    expect(isPaxmlPersonnelFile(paxFile(ANNA_PERSON), 'personal.XML')).toBe(true)
    expect(isPaxmlPersonnelFile(paxFile(ANNA_PERSON), 'personal.csv')).toBe(false)
  })

  it('does not claim a PAXml time file whose people carry no personnummer', () => {
    const timeFile = '<paxml><personal><person anstid="12"><fornamn>Anna</fornamn></person></personal><tidtransaktioner/></paxml>'
    expect(isPaxmlPersonnelText(timeFile)).toBe(false)
    expect(isPaxmlPersonnelText('<Document><person persnr="1"/></Document>')).toBe(false)
  })
})

describe('parseEmployeesFile with a PAXml file', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads the people through the same checks as an Excel row, and asks only for the kommun', async () => {
    const result = await parseEmployeesFile(paxFile(ANNA_PERSON + BO_PERSON), 'LONIN.pax', undefined, { now: NOW })
    expect(result.sheet_name).toBe('PAXml')
    expect(result.rows).toHaveLength(2)
    const [anna, bo] = result.rows
    expect(anna.employee).toMatchObject({
      first_name: 'Anna',
      last_name: 'Åström',
      personnummer: ANNA,
      employee_number: '12',
      personnel_category: 'tjansteman',
      employment_start: '2021-04-01',
      salary_type: 'monthly',
      monthly_salary: 34500,
      tax_table_number: 34,
      tax_column: 1,
      clearing_number: '83279',
      bank_account_number: '1234567897',
      email: 'anna@example.se',
      city: 'Gävle',
    })
    expect(bo.employee).toMatchObject({ salary_type: 'hourly', hourly_rate: 182.5, personnel_category: 'arbetare' })
    // A PAXml file names no folkbokföringskommun: the only errors are the
    // ones a kommun picked in the review step settles.
    for (const row of result.rows) {
      expect(row.is_valid).toBe(false)
      expect(row.tax_place_errors.length).toBeGreaterThan(0)
      expect(row.validation_errors).toEqual(row.tax_place_errors)
    }
    expect(anna.tax_place_errors).toEqual([expect.stringMatching(/^Kommun: /)])
    expect(bo.tax_place_errors).toEqual([expect.stringMatching(/^Skattetabell: /)])
  })

  it('carries a later avgdatum as the employment end', async () => {
    const leaving = BO_PERSON.replace('</anstdatum>', '</anstdatum>\n      <avgdatum>2027-01-31</avgdatum>')
    const result = await parseEmployeesFile(paxFile(leaving), 'LONIN.pax', undefined, { now: NOW })
    expect(result.rows[0].employee.employment_end).toBe('2027-01-31')
    expect(result.rows[0].stated).toContain('employment_end')
  })

  it('never lets a kommun pick settle a table the file got wrong', async () => {
    const wrongTable = ANNA_PERSON.replace('<skattetabell>34.00</skattetabell>', '<skattetabell>0</skattetabell>')
    const result = await parseEmployeesFile(paxFile(wrongTable), 'LONIN.pax', undefined, { now: NOW })
    const [row] = result.rows
    expect(row.validation_errors.some((e) => e.startsWith('Skattetabell: '))).toBe(true)
    expect(row.tax_place_errors.some((e) => e.startsWith('Skattetabell: '))).toBe(false)
  })

  it('says how many people were left out for having left', async () => {
    const left = BO_PERSON.replace('</anstdatum>', '</anstdatum>\n      <avgdatum>2025-01-31</avgdatum>')
    const result = await parseEmployeesFile(paxFile(ANNA_PERSON + left), 'LONIN.pax', undefined, { now: NOW })
    expect(result.rows).toHaveLength(1)
    expect(result.notices).toContainEqual({ code: 'employees_paxml_ended', severity: 'info', params: { count: 1 } })
  })
})
