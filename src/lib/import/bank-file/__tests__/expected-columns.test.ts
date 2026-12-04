/**
 * The refusal BANK_FILE_COLUMNS_UNRECOGNIZED names the columns a bank's
 * format needs. A column the format cannot know its file without must be
 * named as needed, never as one that is "read when present": otherwise a
 * file that lacks it is told it lacks a date or an amount column it has.
 */
import { describe, it, expect } from 'vitest'
import { getAllFormats } from '../formats'
import { parseBankFile } from '../parser'
import { unrecognizedColumnsMessages } from '../columns'

const UNKNOWN_FILE = 'Dag;Vad;Summa kronor\n3 nov;ICA;-500,00\n'

/** Every format that names its columns when it cannot read a file. */
const NAMING_FORMATS = getAllFormats().flatMap((format) => {
  const expected = format.parse(UNKNOWN_FILE).unrecognized_columns?.expected
  return expected ? [{ id: format.id, format, expected }] : []
})

describe('the columns a refusal names as needed', () => {
  it('are named by every bank format that refuses a file it cannot read', () => {
    expect(NAMING_FORMATS.map(({ id }) => id).sort()).toEqual(['handelsbanken', 'lansforsakringar', 'mynt', 'paypal', 'pleo'])
  })

  it.each(NAMING_FORMATS)('$id: are enough for the format to know its file', ({ format, expected }) => {
    const header = [expected.date[0], expected.amount[0], ...expected.required.map((labels) => labels[0])]
    const row = header.map((_, i) => (i === 0 ? '2026-11-03' : i === 1 ? '-500,00' : 'x'))
    const file = `${header.join(';')}\n${row.join(';')}\n`

    expect(format.parse(file).unrecognized_columns).toBeUndefined()
  })
})

describe('PayPal: another PayPal report than the activity download', () => {
  it('is told the columns it lacks, not a date and an amount column it has', () => {
    // A PayPal report with Description where the activity download has Type, and no Status.
    const other = [
      'Date,Time,TimeZone,Description,Currency,Gross,Fee,Net,Balance,Transaction ID',
      '11/03/2026,09:14:02,PST,Express Checkout Payment,SEK,-62.50,0.00,-62.50,437.50,TEST0000000000099',
    ].join('\n')
    const result = parseBankFile(other, 'Download.CSV', 'paypal')
    const columns = result.unrecognized_columns!
    const needs = (message: string, marker: string) => message.slice(message.indexOf(marker)).split('.')[0]
    const messages = unrecognizedColumnsMessages(result.format_name, columns)

    expect(result.format).toBe('paypal')
    expect(needs(messages.sv, 'Filen behöver')).toContain('Type')
    expect(needs(messages.sv, 'Filen behöver')).toContain('Status')
    expect(needs(messages.en, 'The file needs')).toContain('Type')
    expect(columns.expected.optional).not.toContain('Type')
  })
})
