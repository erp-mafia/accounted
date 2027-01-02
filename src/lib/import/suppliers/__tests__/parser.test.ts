import { describe, it, expect } from 'vitest'
import * as XLSX from 'xlsx'
import { resolveSupplierPayee } from '@/lib/payments/supplier-payee'
import { swedbankFifthDigitMissing } from '@/lib/payments/swedbank'
import { parseSuppliersFile } from '../parser'

function buildXlsx(rows: (string | number)[][]): ArrayBuffer {
  const ws = XLSX.utils.aoa_to_sheet(rows)
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Leverantörer')
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
}

describe('parseSuppliersFile', () => {
  it('parses Swedish supplier register with bankgiro/iban', async () => {
    const buffer = buildXlsx([
      ['Namn', 'Orgnr', 'Bankgiro', 'Plusgiro', 'IBAN', 'BIC'],
      ['Acme AB', '5560217780', '123-4567', '12 34 56-7', 'SE3550000000054910000003', 'ESSESESS'],
    ])

    const result = await parseSuppliersFile(buffer, 'lev.xlsx')

    expect(result.rows[0].name).toBe('Acme AB')
    expect(result.rows[0].bankgiro).toBe('123-4567')
    expect(result.rows[0].plusgiro).toBe('123456-7')
    expect(result.rows[0].iban).toBe('SE3550000000054910000003')
    expect(result.rows[0].bic).toBe('ESSESESS')
    expect(result.rows[0].is_valid).toBe(true)
  })

  it('classifies eu_business by VAT prefix', async () => {
    const buffer = buildXlsx([
      ['Namn', 'VAT'],
      ['Müller GmbH', 'DE123456789'],
    ])
    const result = await parseSuppliersFile(buffer, 'eu.xlsx')
    expect(result.rows[0].supplier_type).toBe('eu_business')
  })

  it('flags invalid IBAN format', async () => {
    const buffer = buildXlsx([
      ['Namn', 'IBAN'],
      ['Acme AB', 'NOT-AN-IBAN'],
    ])
    const result = await parseSuppliersFile(buffer, 'bad-iban.xlsx')
    expect(result.rows[0].is_valid).toBe(false)
    expect(result.rows[0].validation_errors).toContain('Ogiltigt IBAN "NOT-AN-IBAN" i kolumnen "IBAN"')
  })

  it('defaults currency to SEK when missing or invalid', async () => {
    const buffer = buildXlsx([
      ['Namn', 'Valuta'],
      ['Acme AB', ''],
      ['Beta AB', 'XYZ'],
      ['Gamma AB', 'EUR'],
    ])
    const result = await parseSuppliersFile(buffer, 'curr.xlsx')
    expect(result.rows[0].default_currency).toBe('SEK')
    expect(result.rows[1].default_currency).toBe('SEK')
    expect(result.rows[2].default_currency).toBe('EUR')
    // Filled in for a new supplier only: an update writes a stated currency.
    expect(result.rows.map((r) => r.default_currency_stated)).toEqual([false, false, true])
  })

  // What each row states, as against what the parser fills in for a new
  // supplier: an update writes only the former.
  it('says what each row states of the type and the country', async () => {
    const buffer = buildXlsx([
      ['Namn', 'Typ', 'Land'],
      ['Acme AB', 'EU', 'DE'],
      ['Beta AB', 'Företag', ''],
      ['Gamma AB', '', 'SE'],
      ['Delta AB', 'Leverantör', ''],
    ])
    const result = await parseSuppliersFile(buffer, 'typ.xlsx')

    expect(result.rows.map((r) => [r.supplier_type, r.supplier_type_stated, r.country, r.country_stated])).toEqual([
      ['eu_business', 'type', 'DE', true],
      // Företag says only that it is a company: a new supplier is Swedish.
      ['swedish_business', 'business', 'SE', false],
      ['swedish_business', null, 'SE', true],
      ['swedish_business', null, 'SE', false],
    ])
  })

  it('states neither the type nor the country without their columns', async () => {
    const buffer = buildXlsx([
      ['Namn', 'VAT'],
      ['Müller GmbH', 'DE123456789'],
    ])
    const result = await parseSuppliersFile(buffer, 'eu.xlsx')

    expect(result.rows[0]).toMatchObject({
      supplier_type: 'eu_business',
      supplier_type_stated: null,
      country_stated: false,
      default_currency_stated: false,
    })
  })

  it('skips rows with empty name', async () => {
    const buffer = buildXlsx([
      ['Namn'],
      ['Acme AB'],
      [''],
      ['Beta AB'],
    ])
    const result = await parseSuppliersFile(buffer, 'sparse.xlsx')
    expect(result.total_rows).toBe(2)
  })

  it('cleans bankgiro number formatting', async () => {
    const buffer = buildXlsx([
      ['Namn', 'Bankgiro'],
      ['Acme AB', '5402 9685'],
    ])
    const result = await parseSuppliersFile(buffer, 'bg.xlsx')
    expect(result.rows[0].bankgiro).toBe('54029685')
  })

  it('preserves Swedish characters when reading a UTF-8 CSV', async () => {
    const csv = new TextEncoder().encode(
      'Namn,Ort\nExempel AB,GÖTEBORG\nKärra AB,HISINGS KÄRRA\n',
    ).buffer
    const result = await parseSuppliersFile(csv, 'lev.csv')
    expect(result.rows[0].city).toBe('GÖTEBORG')
    expect(result.rows[1].city).toBe('HISINGS KÄRRA')
  })

  it('preserves Swedish characters when reading a Windows-1252 CSV', async () => {
    // Ö = 0xD6, Ä = 0xC4 in Windows-1252
    const bytes = [
      0x4e, 0x61, 0x6d, 0x6e, 0x2c, 0x4f, 0x72, 0x74, 0x0a, // "Namn,Ort\n"
      0x41, 0x63, 0x6d, 0x65, 0x2c, 0x47, 0xd6, 0x54, 0x45, 0x42, 0x4f, 0x52, 0x47, 0x0a, // "Acme,GÖTEBORG\n"
      0x42, 0x65, 0x74, 0x61, 0x2c, 0x4b, 0xc4, 0x52, 0x52, 0x41, 0x0a, // "Beta,KÄRRA\n"
    ]
    const result = await parseSuppliersFile(new Uint8Array(bytes).buffer, 'lev.csv')
    expect(result.rows[0].city).toBe('GÖTEBORG')
    expect(result.rows[1].city).toBe('KÄRRA')
  })
  // Detection now reports -1 rather than claiming column 0 as the name (#2548),
  // so the preview must still parse: confidence is 0, so the UI shows the
  // mapping step with these rows and the user picks the real name column.
  it('still previews rows when no name column was detected', async () => {
    const buffer = buildXlsx([
      ['Leverantörsnummer', 'Bankgiro'],
      ['LEV-001', '123-4567'],
    ])

    const result = await parseSuppliersFile(buffer, 'lev.xlsx')

    expect(result.detected_columns.name_col).toBe(-1)
    expect(result.detected_columns.confidence).toBe(0)
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0].name).toBe('LEV-001')
  })

  // PH 204: a detected column whose every cell fails its field is the wrong
  // column; the mapping step opens with it empty instead of a review step of
  // rows that cannot be fixed.
  it('unmaps a detected e-mail column that holds no e-mail address', async () => {
    const buffer = buildXlsx([
      ['Namn', 'Epost-kod', 'IBAN'],
      ['Acme AB', '123 45', 'SE3550000000054910000003'],
      ['Beta AB', '411 01', ''],
    ])
    const result = await parseSuppliersFile(buffer, 'lev.xlsx')

    expect(result.detected_columns.email_col).toBeNull()
    expect(result.detected_columns.iban_col).toBe(2)
    expect(result.detected_columns.confidence).toBeLessThan(0.8)
    expect(result.warnings.join(' ')).toContain('Kolumnen "Epost-kod" läses inte in som E-post')
    expect(result.rows.every((r) => r.is_valid)).toBe(true)
  })
})

describe('a supplier file with a bank account', () => {
  const parse = async (...rows: string[][]) => (await parseSuppliersFile(buildXlsx(rows), 'lev.xlsx')).rows

  it.each([
    ['Clearingnummer', 'Kontonummer'],
    ['Clearingnr', 'Kontonr'],
    ['Clearing', 'Bankkonto'],
    ['Clearing number', 'Account number'],
  ])('reads %s and %s as the account a payment goes to', async (clearing, account) => {
    const [row] = await parse(['Namn', clearing, account], ['Leverantör AB', '8327-9', '123 456 789-0'])
    expect(row).toMatchObject({ clearing_number: '8327-9', account_number: '123 456 789-0' })
    expect(resolveSupplierPayee({ ...row, bank_account: null })).toEqual({
      ok: true, payee: { type: 'bank_account', clearing: '83279', account: '1234567890' },
    })
  })

  it.each(['Clearing- och kontonummer', 'Clearing/konto', 'Clearing/Account', 'Bankkonto'])(
    'splits one column for both (%s)',
    async (header) => {
      const [row] = await parse(['Namn', header], ['Leverantör AB', '3300-1234567'])
      expect(row).toMatchObject({ clearing_number: '3300', account_number: '1234567' })
    },
  )

  it.each(['8327-9 123 456 78', '83279 123 456 78'])('keeps the fifth clearing digit out of the account (%s)', async (typed) => {
    const [row] = await parse(['Namn', 'Bankkonto'], ['Leverantör AB', typed])
    expect(row).toMatchObject({ clearing_number: typed.split(' ')[0], account_number: '123 456 78' })
    expect(swedbankFifthDigitMissing(row.clearing_number, row.account_number)).toBe(false)
  })

  it.each([
    ['one column', ['Namn', 'Bankkonto'], ['Leverantör AB', '8327-9 12345X6789']],
    ['two columns', ['Namn', 'Clearing', 'Kontonummer'], ['Leverantör AB', '8327-9', '12345X6789']],
  ])('never pays an account with a letter in it as its digits (%s)', async (_, headers, line) => {
    const [row] = await parse(headers, line)
    expect(resolveSupplierPayee({ ...row, bank_account: null })).toEqual({ ok: false, reason: 'payee_invalid' })
  })

  it('reads a digit that is not the clearing number\'s check digit as the account\'s first', async () => {
    const [row] = await parse(['Namn', 'Bankkonto'], ['Leverantör AB', '8327-1 234 567'])
    expect(row).toMatchObject({ clearing_number: '8327', account_number: '1 234 567' })
  })

  it('never guesses a clearing number, and leaves out one without an account', async () => {
    const rows = await parse(['Namn', 'Clearing', 'Kontonummer'], ['A', '', '83279123456789'], ['B', '3300', ''])
    expect(rows[0]).toMatchObject({ clearing_number: null, account_number: '83279123456789' })
    expect(resolveSupplierPayee({ ...rows[0], bank_account: null })).toEqual({ ok: false, reason: 'payee_invalid' })
    expect(rows[1]).toMatchObject({ clearing_number: null, account_number: null })
  })
})
