import { describe, expect, it } from 'vitest'
import { maskIdentifiersInText } from '../identifiers-in-text'

/** A line description as a reading writes it, with the identifier inside. */
const line = (identifier: string) => `Hyra november, betalas till ${identifier} senast 30 nov`

describe('maskIdentifiersInText', () => {
  it.each([
    ['a Swedish IBAN, compact', 'SE4550000000058398257466', '[IBAN]'],
    ['a Swedish IBAN in groups', 'SE45 5000 0000 0583 9825 7466', '[IBAN]'],
    ['a German IBAN', 'DE89370400440532013000', '[IBAN]'],
    ['a Swedish VAT number', 'SE556035867201', '[momsnummer]'],
    ['a German VAT number', 'DE123456789', '[momsnummer]'],
    ['a French VAT number', 'FR40303265045', '[momsnummer]'],
    ['an organisationsnummer', '556035-8672', '[organisationsnummer]'],
    ['an organisationsnummer without its hyphen', '5560358672', '[nummer]'],
    ['a bankgiro number', '5050-1055', '[bankgiro]'],
    ['a short bankgiro number', '123-4567', '[bankgiro]'],
    ['a plusgiro number', '4789234-1', '[plusgiro]'],
    ['a plusgiro number in pairs', '47 89 23-4', '[plusgiro]'],
    ['a card number', '4111 1111 1111 1111', '[kortnummer]'],
    ['a card number with hyphens', '4111-1111-1111-1111', '[kortnummer]'],
    ['an OCR number', '4711000123456', '[nummer]'],
    ['an e-mail address', 'hyra@svensson.se', '[e-postadress]'],
    ['a Swedish mobile number', '070-123 45 67', '[telefonnummer]'],
    ['a Stockholm number', '08-123 456 78', '[telefonnummer]'],
    ['a number with its country code', '+46 70 123 45 67', '[telefonnummer]'],
  ])('masks %s inside a line description', (_what, identifier, placeholder) => {
    const masked = maskIdentifiersInText(line(identifier))
    expect(masked).toBe(line(placeholder))
    expect(masked).not.toContain(identifier)
  })

  it('masks a personnummer by its own rule, keeping the birth date', () => {
    expect(maskIdentifiersInText(line('19800101-1234'))).toBe(line('19800101-XXXX'))
  })

  it('leaves amounts, dates, percentages, year spans and short numbers as they are', () => {
    const plain = 'Licens 2025-2026, 12 500,00 kr, moms 25 %, 2026-11-03 2026-11-30, artikel 4711, 3 st'
    expect(maskIdentifiersInText(plain)).toBe(plain)
  })

  it('changes nothing when run twice', () => {
    const once = maskIdentifiersInText('SE4550000000058398257466 556035-8672 hyra@svensson.se 070-123 45 67 4711000123456')
    expect(maskIdentifiersInText(once)).toBe(once)
  })
})
