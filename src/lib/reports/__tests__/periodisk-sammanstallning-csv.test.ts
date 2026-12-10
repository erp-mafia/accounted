import { describe, it, expect } from 'vitest'
import {
  buildPeriodiskSammanstallningCsv,
  formatPeriodCode,
  psFilerProblem,
  PsCsvBuildError,
} from '../periodisk-sammanstallning-csv'
import type { PeriodiskSammanstallningReport, PsRow } from '../periodisk-sammanstallning'

function mkReport(partial: Partial<PeriodiskSammanstallningReport> = {}): PeriodiskSammanstallningReport {
  return {
    period: { type: 'monthly', year: 2025, period: 5, start: '2025-05-01', end: '2025-05-31', label: 'Maj 2025' },
    rows: [],
    warnings: [],
    totals: { services: 0, goods: 0, triangulation: 0, grand: 0, rowCount: 0 },
    reconciliation: { ruta39: null, ruta35: null, ruta38: null, matches: null, tolerance: 1 },
    ...partial,
  }
}

/** A row; a column counts as booked when it has an amount, unless `booked` says otherwise. */
function row(
  country: string,
  vatNumber: string,
  amounts: Partial<Pick<PsRow, 'goods' | 'triangulation' | 'services'>>,
  booked: Partial<PsRow['booked']> = {},
): PsRow {
  const goods = amounts.goods ?? 0
  const triangulation = amounts.triangulation ?? 0
  const services = amounts.services ?? 0
  return {
    country,
    vatNumber,
    goods,
    triangulation,
    services,
    booked: { goods: goods !== 0, triangulation: triangulation !== 0, services: services !== 0, ...booked },
    customerId: null,
    customerName: null,
    customers: [],
    hasBlockingIssue: false,
  }
}

/**
 * Skatteverket's "Exempel 1" from "Lämna periodisk sammanställning med
 * filöverföring" (skatteverket.se, read 2026-12-09), copied as published:
 * "Fil med uppgifter om varuförsäljning, trepartshandel, tjänsteförsäljning
 * samt överföring till avropslager." Two things in it this file never writes:
 * the last row, a transfer to call-off stock (X), and the space the page
 * shows between the semicolon and the e-mail, which is no part of an e-mail
 * address (Exempel 2 and 3 show it too).
 */
const SKV_EXEMPEL_1 = [
  'SKV574008;',
  '556000016701;2001;Per Persson;0123-45690; post@filmkopia.se',
  'FI01409351;16400;;;',
  'DK31283522;21700;13600;;',
  'ESA28480514;3200;;15300;',
  'DE262875793;X;;',
] as const

const EXEMPEL_1_REPORT = mkReport({
  period: { type: 'monthly', year: 2020, period: 1, start: '2020-01-01', end: '2020-01-31', label: 'Januari 2020' },
  rows: [
    row('FI', '01409351', { goods: 16400 }),
    row('DK', '31283522', { goods: 21700, triangulation: 13600 }),
    row('ES', 'A28480514', { goods: 3200, services: 15300 }),
  ],
  totals: { services: 15300, goods: 41300, triangulation: 13600, grand: 70200, rowCount: 3 },
})

const FILER = {
  vatNumber: 'SE556000016701',
  contactName: 'Per Persson',
  contactPhone: '0123-45690',
  contactEmail: 'post@filmkopia.se',
}

const lines = (content: Buffer) => content.toString('latin1').split('\r\n')

describe('formatPeriodCode', () => {
  it("monthly: YYMM, Skatteverket's examples 2212 and 2301", () => {
    expect(formatPeriodCode('monthly', 2022, 12)).toBe('2212')
    expect(formatPeriodCode('monthly', 2023, 1)).toBe('2301')
    expect(formatPeriodCode('monthly', 2020, 1)).toBe('2001')
  })
  it("quarterly: YY-Q, Skatteverket's examples 22-4 and 23-1", () => {
    expect(formatPeriodCode('quarterly', 2022, 4)).toBe('22-4')
    expect(formatPeriodCode('quarterly', 2023, 1)).toBe('23-1')
  })
  it('throws on invalid month', () => {
    expect(() => formatPeriodCode('monthly', 2025, 13)).toThrow(PsCsvBuildError)
    expect(() => formatPeriodCode('monthly', 2025, 0)).toThrow()
  })
  it('throws on invalid quarter', () => {
    expect(() => formatPeriodCode('quarterly', 2025, 5)).toThrow()
  })
})

describe("buildPeriodiskSammanstallningCsv: Skatteverket's Exempel 1", () => {
  it('writes the example byte for byte, CRLF and ISO-8859-1', () => {
    const { content } = buildPeriodiskSammanstallningCsv(EXEMPEL_1_REPORT, FILER)
    const expected = [
      SKV_EXEMPEL_1[0],
      SKV_EXEMPEL_1[1].replace('; post@', ';post@'),
      SKV_EXEMPEL_1[2],
      SKV_EXEMPEL_1[3],
      SKV_EXEMPEL_1[4],
    ].join('\r\n') + '\r\n'
    expect(content.equals(Buffer.from(expected, 'latin1'))).toBe(true)
  })

  it('puts goods, trepartshandel and services in that order', () => {
    const [, , fi, dk, es] = lines(buildPeriodiskSammanstallningCsv(EXEMPEL_1_REPORT, FILER).content)
    expect(fi).toBe(SKV_EXEMPEL_1[2])
    expect(dk).toBe(SKV_EXEMPEL_1[3])
    expect(es).toBe(SKV_EXEMPEL_1[4])
  })

  it('writes the 12-digit momsregistreringsnummer without SE, given with or without it', () => {
    for (const vatNumber of ['SE556000016701', '556000016701']) {
      const [, filerLine] = lines(buildPeriodiskSammanstallningCsv(EXEMPEL_1_REPORT, { ...FILER, vatNumber }).content)
      expect(filerLine.startsWith('556000016701;2001;')).toBe(true)
    }
  })
})

describe('buildPeriodiskSammanstallningCsv', () => {
  it('emits empty fields rather than zeros', () => {
    const report = mkReport({ rows: [row('DE', '123456789', { services: 1000 })] })
    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text).toContain('DE123456789;;;1000;')
    expect(text).not.toContain(';0;')
  })

  it('renders negative amounts as signed integers', () => {
    const report = mkReport({ rows: [row('DE', '123456789', { goods: -1234 })] })
    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text).toContain('DE123456789;-1234;;;')
  })

  it('latin1 encoding preserves Swedish characters', () => {
    const { content } = buildPeriodiskSammanstallningCsv(mkReport(), { ...FILER, contactName: 'Åsa Östberg' })
    expect(content.toString('latin1')).toContain('Åsa Östberg')
    // Å is 0xC5 in latin1 (0xC3 0x85 in utf-8).
    expect(content.indexOf(0xC5)).toBeGreaterThan(0)
  })

  it('refuses to build with blocking errors', () => {
    const report = mkReport({ warnings: [{ level: 'error', code: 'MISSING_COUNTRY', message: 'oops' }] })
    expect(() => buildPeriodiskSammanstallningCsv(report, FILER)).toThrow(PsCsvBuildError)
  })

  it('writes 0 in a column whose sales net to 0 kr and keeps the buyer, the other columns empty', () => {
    // "Om det sammanlagda beloppet blir 0 kronor anger du 0." A sale and its
    // credit in the same period: the buyer is reported, with 0 in the column
    // the sale was in.
    const report = mkReport({
      rows: [
        row('DE', '123456789', {}, { services: true }),
        row('DK', '31283523', { goods: 5000 }, { services: true }),
      ],
    })
    const [, , de, dk] = lines(buildPeriodiskSammanstallningCsv(report, FILER).content)
    expect(de).toBe('DE123456789;;;0;')
    expect(dk).toBe('DK31283523;5000;;0;')
  })

  it('skips a row with no sales in any column', () => {
    const report = mkReport({ rows: [row('DE', '111111111', { services: 100 }), row('FR', '22222222222', {})] })
    const text = buildPeriodiskSammanstallningCsv(report, FILER).content.toString('latin1')
    expect(text).toContain('DE111111111')
    expect(text).not.toContain('FR22222222222')
  })

  const QUARTER_2 = { type: 'quarterly', year: 2025, period: 2, start: '2025-04-01', end: '2025-06-30', label: 'Kvartal 2 2025' } as const

  it("names the file with the letters and digits Skatteverket's rule for the file name allows", () => {
    // "Filnamnet är valfritt, men kan bara innehålla bokstäverna A-Z, a-z och
    // siffrorna 0-9", with "ändelsen .txt eller .csv".
    for (const report of [mkReport(), mkReport({ period: QUARTER_2 })]) {
      expect(buildPeriodiskSammanstallningCsv(report, FILER).filename).toMatch(/^[A-Za-z0-9]+\.csv$/)
    }
  })

  it('filename carries YYMM for monthly and the momsregistreringsnummer', () => {
    expect(buildPeriodiskSammanstallningCsv(mkReport(), FILER).filename).toBe('PeriodiskSammanstallning2505SE556000016701.csv')
  })

  it('filename carries YYQn for quarterly', () => {
    const report = mkReport({ period: QUARTER_2 })
    expect(buildPeriodiskSammanstallningCsv(report, FILER).filename).toBe('PeriodiskSammanstallning25Q2SE556000016701.csv')
  })
})

describe('line 2 within the limits the e-tjänst refuses a file for', () => {
  const build = (filer: Omit<Partial<typeof FILER>, 'contactEmail'> & { contactEmail?: string | null }) =>
    buildPeriodiskSammanstallningCsv(mkReport(), { ...FILER, ...filer })

  it('refuses an organisationsnummer or anything else that is not 12 digits', () => {
    for (const vatNumber of ['5560000167', '556000-0167', 'SE5560000167', 'SE55600001670101', '']) {
      expect(() => build({ vatNumber })).toThrow(PsCsvBuildError)
      expect(psFilerProblem({ ...FILER, vatNumber })?.field).toBe('vat_number')
    }
  })

  it('takes a name of 35 characters and refuses 36', () => {
    expect(() => build({ contactName: 'A'.repeat(35) })).not.toThrow()
    const problem = psFilerProblem({ ...FILER, contactName: 'A'.repeat(36) })
    expect(problem).toMatchObject({ reason: 'INVALID_FILER_INFO', field: 'tax_contact_name' })
    expect(problem?.sv).toContain('35')
    expect(() => build({ contactName: 'A'.repeat(36) })).toThrow(PsCsvBuildError)
  })

  it('refuses a missing name or phone', () => {
    expect(psFilerProblem({ ...FILER, contactName: '  ' })).toMatchObject({ reason: 'MISSING_FILER_INFO', field: 'tax_contact_name' })
    expect(psFilerProblem({ ...FILER, contactPhone: '' })).toMatchObject({ reason: 'MISSING_FILER_INFO', field: 'tax_contact_phone' })
  })

  it('leaves out the spaces between digit groups and nothing else', () => {
    expect(lines(build({ contactPhone: '08-123 45 67' }).content)[1]).toBe('556000016701;2505;Per Persson;08-1234567;post@filmkopia.se')
    expect(lines(build({ contactPhone: '+46 70 123 45 67' }).content)[1]).toContain(';+46701234567;')
  })

  it('refuses a phone with other characters than digits, hyphens and a leading plus sign', () => {
    for (const contactPhone of ['(08) 123 45 67', '08/1234567', '08-123+4567', '08.123.45.67', '---']) {
      expect(psFilerProblem({ ...FILER, contactPhone })).toMatchObject({ reason: 'INVALID_FILER_INFO', field: 'tax_contact_phone' })
      expect(() => build({ contactPhone })).toThrow(PsCsvBuildError)
    }
  })

  it('takes a phone of 17 characters and refuses 18', () => {
    expect(() => build({ contactPhone: '+4670-12345678901' })).not.toThrow()
    expect(psFilerProblem({ ...FILER, contactPhone: '+4670-123456789012' })?.field).toBe('tax_contact_phone')
  })

  it('takes no e-mail: the field is optional and left empty', () => {
    for (const contactEmail of ['', null, undefined]) {
      expect(lines(build({ contactEmail }).content)[1]).toBe('556000016701;2505;Per Persson;0123-45690;')
    }
  })
})
