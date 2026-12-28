import { describe, it, expect } from 'vitest'
import {
  parseVoucherRefFromFileName,
  parseVoucherRefsFromFileName,
  sourceRefText,
} from '@/lib/documents/filename-voucher-ref'

describe('parseVoucherRefFromFileName', () => {
  it('parses the SpeedLedger prefix form (series + number + internal id)', () => {
    expect(parseVoucherRefFromFileName('A31_8c2db060-79ba-4b6e-9f3d-4b0042aa5c52.pdf')).toEqual({
      series: 'A',
      number: 31,
      pattern: 'series_number',
      autoSelectable: true,
    })
  })

  it('parses a bare series + number filename', () => {
    expect(parseVoucherRefFromFileName('V123.pdf')).toMatchObject({ series: 'V', number: 123 })
  })

  it.each([
    ['A-31 kvitto.pdf', 'A', 31],
    ['A_31.jpg', 'A', 31],
    ['A 31 leverantorsfaktura.png', 'A', 31],
    ['2024-A-31.pdf', 'A', 31],
    ['2024_A31_underlag.pdf', 'A', 31],
    ['ver_A31.pdf', 'A', 31],
    ['Verifikat A31.pdf', 'A', 31],
    ['BC7.pdf', 'BC', 7],
  ])('parses %s', (fileName, series, number) => {
    expect(parseVoucherRefFromFileName(fileName)).toMatchObject({ series, number })
  })

  it('uppercases the series so a lowercase export still joins', () => {
    expect(parseVoucherRefFromFileName('a31_x.pdf')).toMatchObject({ series: 'A' })
  })

  it.each([
    // Paper sizes: every scanner emits an A4.pdf.
    'A4.pdf',
    'A4 scan.pdf',
    'a4.pdf',
    'A3 ritning.pdf',
    // A batch scanner's zero-padded counter normalizes onto the same refs.
    'A0004.pdf',
    'A001.pdf',
    // Skatteverket blanketter and quarters.
    'K10.pdf',
    'K10 blankett 2024.pdf',
    'K4.pdf',
    'N9.pdf',
    'Q1 2024.pdf',
  ])('parses %s but never pre-selects it: more often a document name than a ref', (fileName) => {
    const parsed = parseVoucherRefFromFileName(fileName)
    expect(parsed).not.toBeNull()
    expect(parsed?.autoSelectable).toBe(false)
  })

  it.each(['IMG_0031.jpg', 'DSC00123.JPG', 'DOC001.pdf', 'SCN0007.pdf', 'Del 1 av 3.pdf'])(
    'parses %s but never pre-selects a three-letter series: cameras, not ledgers',
    (fileName) => {
      const parsed = parseVoucherRefFromFileName(fileName)
      expect(parsed).not.toBeNull()
      expect(parsed?.autoSelectable).toBe(false)
    },
  )

  it.each([
    ['A7.pdf', 'A', 7],
    ['A31.pdf', 'A', 31],
    ['K1.pdf', 'K', 1],
    ['K14.pdf', 'K', 14],
    ['LB2.pdf', 'LB', 2],
  ])('keeps %s auto-selectable: just outside the collision list', (fileName, series, number) => {
    expect(parseVoucherRefFromFileName(fileName)).toEqual({
      series,
      number,
      pattern: 'series_number',
      autoSelectable: true,
    })
  })

  it.each([
    'underlag/2024/A31_kvitto.pdf',
    'underlag\\A31.pdf',
    // The manual-reference box feeds arbitrary typed text through this same
    // parser. Splitting on the separator would turn a typed date into a
    // voucher number and hand the user an irreversible link to approve.
    '2024/01/31 kvitto.pdf',
    '2024/01/31',
  ])('does not strip a path component out of %s', (input) => {
    expect(parseVoucherRefFromFileName(input)).toBeNull()
  })

  it.each([
    ['Verifikation 31.pdf', 31],
    ['verifikation31.pdf', 31],
    ['Verifikat 31.pdf', 31],
    // `ver` is a prefix word, not a series: without that rule this one form
    // came back auto-selectable while every spelled-out variant did not.
    ['ver 31.pdf', 31],
    ['ver31.pdf', 31],
    ['VER-31.pdf', 31],
    ['ver.31.pdf', 31],
  ])('reads %s as a series-less reference, not a bogus series', (fileName, number) => {
    expect(parseVoucherRefFromFileName(fileName)).toEqual({
      series: null,
      number,
      pattern: 'number_only',
      autoSelectable: false,
    })
  })

  it('returns a series-less parse for a number-only name, never auto-selectable', () => {
    expect(parseVoucherRefFromFileName('31.pdf')).toEqual({
      series: null,
      number: 31,
      pattern: 'number_only',
      autoSelectable: false,
    })
    expect(parseVoucherRefFromFileName('31_kvitto.pdf')).toMatchObject({ series: null, number: 31 })
  })

  it.each([
    '20240131.pdf',
    '20240131_kvitto.pdf',
    '2024-01-31 kvitto.pdf',
    '2024_01_31.pdf',
    // Unpadded components, two-digit years and space separators are just as
    // common in receipt exports and used to slip through as voucher 2024 / 24.
    '2024-1-31 kvitto.pdf',
    '2024_1_31.pdf',
    '2024.1.31.pdf',
    '2024 01 31 kvitto.pdf',
    '24-01-31 kvitto.pdf',
    '2024/01/31.pdf',
    // Day-first and US order: the day would otherwise become a voucher number
    // that always exists in the year.
    '31.01.2024.pdf',
    '31-01-2024.pdf',
    '31_01_2024.pdf',
    '31.1.2024.pdf',
    '24.12.2024 julbord.pdf',
    '03.04.2025 ICA.pdf',
    '12.24.2024.pdf',
    '01-31-2024.pdf',
    '1-31-2024 receipt.pdf',
    '31/1/2024.pdf',
  ])('refuses the date-named file %s rather than reading it as a number', (fileName) => {
    expect(parseVoucherRefFromFileName(fileName)).toBeNull()
  })

  it.each(['2024.pdf', '2024_kvitto.pdf', '1999.pdf'])(
    'refuses the year-shaped series-less name %s',
    (fileName) => {
      expect(parseVoucherRefFromFileName(fileName)).toBeNull()
    },
  )

  it.each([
    'kvitto.pdf',
    'Faktura2024.pdf',
    'A31kvitto.pdf',
    'Version2_kvitto.pdf',
    '',
    '.pdf',
  ])('returns null for %s instead of guessing', (fileName) => {
    expect(parseVoucherRefFromFileName(fileName)).toBeNull()
  })

  it('rejects a zero voucher number', () => {
    expect(parseVoucherRefFromFileName('A0.pdf')).toBeNull()
    expect(parseVoucherRefFromFileName('0.pdf')).toBeNull()
  })

  it('handles a filename with no extension at all', () => {
    expect(parseVoucherRefFromFileName('A31_8c2db060-79ba-4b6e-9f3d-4b0042aa5c52')).toMatchObject({
      series: 'A',
      number: 31,
    })
  })
})

describe('parseVoucherRefsFromFileName', () => {
  /** `TR11-1` where the name can be preselected, `TR11-1?` where a person confirms it. */
  const read = (fileName: string, ...yearSeries: string[]) =>
    parseVoucherRefsFromFileName(fileName, new Set(yearSeries))
      .map((ref) => `${sourceRefText(ref.series, ref.number)}${ref.autoSelectable ? '' : '?'}`)

  it.each([
    'TR11-1.pdf', 'tr11_1.pdf', 'TR11 1.pdf', 'TR11.1.pdf', 'TR11-1_kvitto.pdf', '2024-TR11-1.pdf', 'ver TR11-1.pdf', 'TR11-0001.pdf',
  ])('reads %s as number 1 of series TR11 when the year has that series', (fileName) => {
    expect(read(fileName, 'A', 'TR11')).toEqual(['TR11-1'])
  })

  it('returns both readings, neither preselected, when the year has TR and TR11', () => {
    expect(read('TR11-1.pdf', 'TR', 'TR11')).toEqual(['TR11?', 'TR11-1?'])
  })

  it('takes the series that ends where the name puts its separator', () => {
    expect(read('TR11-1.pdf', 'TR11', 'TR12')).toEqual(['TR11-1'])
    expect(read('TR1-11.pdf', 'TR1', 'TR11', 'TR12')).toEqual(['TR1-11'])
  })

  it('asks when a shorter series with a digit can explain the name as a second page', () => {
    expect(read('TR11-1.pdf', 'TR1', 'TR11', 'TR12')).toEqual(['TR11-1?'])
    expect(read('B11_2.pdf', 'B1', 'B11')).toEqual(['B11-2?'])
  })

  it('never preselects a name without a separator that a series with a digit can explain', () => {
    expect(read('TR111.pdf', 'TR', 'TR11')).toEqual(['TR111?', 'TR11-1?'])
    expect(read('TR111.pdf', 'TR11')).toEqual(['TR11-1?'])
  })

  it('reads series that start with a digit, or are nothing else', () => {
    expect(read('1A-5.pdf', '1A')).toEqual(['1A5'])
    expect(read('1A5.pdf', '1A')).toEqual(['1A5?'])
    expect(read('1-5.pdf', '1', '2')).toEqual(['1?', '1-5?'])
    expect(read('31.pdf', '3')).toEqual(['31?'])
  })

  it('never preselects a series that is only digits', () => {
    expect(read('12-1234.pdf', '10', '12')).toEqual(['12?', '12-1234?'])
    expect(read('ver 12-1234.pdf', '10', '12')).toEqual(['12?', '12-1234?'])
  })

  it('leaves a month and an amount for a person to place, as in a year without such a series', () => {
    expect(read('2024-12-1234.pdf', '10', '12')).toEqual([])
    expect(read('2024-10 450 kr kvitto.pdf', '1', '10')).toEqual([])
  })

  it('knows a series whose name starts with the word a name can have ahead of it', () => {
    expect(read('VER1A-5.pdf', 'VER1A')).toEqual(['VER1A5'])
    expect(read('VER1A-5.pdf', '1A', 'VER1A')).toEqual(['VER1A5?', '1A5?'])
    expect(read('2024-VER1A-5.pdf', '1A', 'VER1A')).toEqual(['VER1A5?', '1A5?'])
    expect(read('ver 1A-5.pdf', '1A', 'VER1A')).toEqual(['1A5'])
  })

  it('reads a separator of more than one character', () => {
    expect(read('TR11 - 1.pdf', 'TR', 'TR11')).toEqual(['TR11?', 'TR11-1?'])
    expect(read('TR11--1.pdf', 'TR11')).toEqual(['TR11-1'])
  })

  it('asks when the name can be a numbered series the import left out, or wrote with a space', () => {
    expect(read('TR13-1.pdf', 'TR', 'TR11')).toEqual(['TR13?'])
    expect(read('TR11 nr 1.pdf', 'TR', 'TR11')).toEqual(['TR11?'])
    expect(read('TR11-1.pdf', 'TR', 'TR 11')).toEqual(['TR11?'])
    expect(read('TR13_8c2db060-79ba-4b6e.pdf', 'TR', 'TR11')).toEqual(['TR13'])
    expect(read('TR13_kvitto.pdf', 'TR', 'TR11')).toEqual(['TR13'])
  })

  it('preselects nothing in a year with too many series to read', () => {
    const refs = ['TR11-1.pdf', 'A31.pdf', 'kvitto.pdf'].flatMap((name) => parseVoucherRefsFromFileName(name, null))
    expect(refs.map((ref) => [ref.series, ref.number, ref.autoSelectable])).toEqual([['TR', 11, false], ['A', 31, false]])
  })

  it('keeps a paper size or a blankett as a question', () => {
    expect(read('K10-2.pdf', 'K10')).toEqual(['K10-2?'])
  })

  it('still refuses a file named after its date', () => {
    expect(read('2024-01-31.pdf', '2024', '1')).toEqual([])
    expect(read('31-1-2024.pdf', '31')).toEqual([])
  })

  it.each([
    'A31_90470_1_faktura.pdf', 'TR11-1.pdf', 'A4.pdf', '31.pdf', 'IMG_0031.jpg', 'kvitto.pdf', '2024-01-31.pdf',
  ])('reads %s as the name alone does when no series in the year has a digit', (fileName) => {
    const alone = parseVoucherRefFromFileName(fileName)
    expect(parseVoucherRefsFromFileName(fileName, new Set())).toEqual(alone ? [alone] : [])
    expect(parseVoucherRefsFromFileName(fileName, new Set(['A', 'B', 'TR']))).toEqual(alone ? [alone] : [])
  })

  it('leaves the other names of a year with such a series alone', () => {
    expect(read('A31_90470_1_faktura.pdf', 'A', 'TR11')).toEqual(['A31'])
    expect(read('B7.pdf', 'A', 'TR11')).toEqual(['B7'])
    expect(read('TR11.pdf', 'TR', 'TR11')).toEqual(['TR11'])
  })
})

describe('sourceRefText', () => {
  it('keeps a series that ends in a digit apart from the number', () => {
    expect(sourceRefText('A', 31)).toBe('A31')
    expect(sourceRefText('TR11', 1)).toBe('TR11-1')
    expect(sourceRefText('1A', 5)).toBe('1A5')
    expect(sourceRefText(null, 31)).toBe('31')
  })
})
