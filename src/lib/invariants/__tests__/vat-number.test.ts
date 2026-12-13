import { describe, expect, it } from 'vitest'
import { EU_COUNTRIES } from '@/lib/vat/eu-countries'
import { compactVatNumber, isMalformedEuVatNumber, VAT_NUMBER_FORMATS } from '../vat-number'

describe('VAT_NUMBER_FORMATS', () => {
  const fits = (number: string) => VAT_NUMBER_FORMATS[number.slice(0, 2)].pattern.test(number.slice(2))

  it('has every member state, by its VIES prefix', () => {
    expect(Object.keys(VAT_NUMBER_FORMATS).sort()).toEqual(EU_COUNTRIES.map((c) => c.vatPrefix).sort())
  })

  // The Commission's table (VIES FAQ, question 11) and Skatteverket's
  // ("Momsregistreringsnummer (VAT-nummer) i EU-länderna"), state by state.
  it.each([
    ['Belgium: ten digits, the first 0 or 1', ['BE0123456749', 'BE1000000021'], ['BE123456749', 'BE2123456749', 'BE01234567490']],
    ['Spain: the first or the last a letter, not both digits', ['ESX1234567L', 'ESB12345678', 'ES12345678Z'], ['ES123456789', 'ES1234567', 'ESBB1234567']],
    ['France: no I or O, which are read for 1 and 0', ['FR40303265045', 'FRK7399859412', 'FR1B123456789', 'FRAB123456789'], ['FRO2303265045', 'FR4I303265045', 'FR403032650']],
    ['Ireland: a letter last, and + or * second on the oldest', ['IE8Z49289F', 'IE8+49289F', 'IE8*49289F', 'IE1234567A', 'IE1234567FA'], ['IE12345678', 'IE123456789', 'IEA234567A']],
    ['Lithuania: nine or twelve digits, nothing between', ['LT123456789', 'LT123456789012'], ['LT1234567890', 'LT12345678901']],
    ['the Netherlands: B in the tenth place', ['NL000099998B57'], ['NL000099998A57', 'NL000099998B5']],
  ])('%s', (_label, right, wrong) => {
    expect(right.filter((number) => !fits(number))).toEqual([])
    expect(wrong.filter(fits)).toEqual([])
  })

  it('says in words what the pattern asks, for every state whose numbers are so many digits', () => {
    const plain = Object.entries(VAT_NUMBER_FORMATS).flatMap(([prefix, format]) => {
      const count = /^(\d+) siffror$/.exec(format.sv)?.[1]
      return count ? [{ prefix, count: Number(count), format }] : []
    })
    expect(plain).toHaveLength(16)
    for (const { prefix, count, format } of plain) {
      expect([prefix, format.en]).toEqual([prefix, `${count} digits`])
      expect([prefix, [count - 1, count, count + 1].map((n) => format.pattern.test('1'.repeat(n)))]).toEqual([prefix, [false, true, false]])
    }
  })
})

describe('isMalformedEuVatNumber (crm#1411)', () => {
  it('flags an EU prefix whose national part is not that state\'s VAT number', () => {
    // A US seller's VAT-code label printed beside its tax line, read as a Swedish VAT number.
    expect(isMalformedEuVatNumber('SESL000D')).toBe(true)
    // An organisationsnummer with SE in front: a Swedish VAT number is SE + 12 digits.
    expect(isMalformedEuVatNumber('SE5566778899')).toBe(true)
    expect(isMalformedEuVatNumber('DE12345')).toBe(true)
    expect(isMalformedEuVatNumber('SE')).toBe(true)
  })

  it('accepts real numbers, however they are printed', () => {
    expect(isMalformedEuVatNumber('SE556012579001')).toBe(false)
    expect(isMalformedEuVatNumber('se 5560 1257 9001')).toBe(false)
    expect(isMalformedEuVatNumber('SE556012-579001')).toBe(false)
    expect(isMalformedEuVatNumber('SESE556012579001')).toBe(false)
    expect(isMalformedEuVatNumber('DE811234567')).toBe(false)
    expect(isMalformedEuVatNumber('IE3668997OH')).toBe(false)
    expect(isMalformedEuVatNumber('NL123456789B01')).toBe(false)
    expect(isMalformedEuVatNumber('EL094014201')).toBe(false)
    expect(isMalformedEuVatNumber('GR094014201')).toBe(false)
    // A Belgian number may open with 1 as well as 0.
    expect(isMalformedEuVatNumber('BE 1000.000.021')).toBe(false)
  })

  it('does not judge a prefix it has no format for, or no value', () => {
    expect(isMalformedEuVatNumber('GB123456789')).toBe(false)
    expect(isMalformedEuVatNumber('NO923609016MVA')).toBe(false)
    expect(isMalformedEuVatNumber('XI123456789')).toBe(false)
    expect(isMalformedEuVatNumber('556012579001')).toBe(false)
    expect(isMalformedEuVatNumber(null)).toBe(false)
    expect(isMalformedEuVatNumber('')).toBe(false)
  })

  it('compacts separators and a prefix printed twice', () => {
    expect(compactVatNumber('SE 5560.1257-9001')).toBe('SE556012579001')
    expect(compactVatNumber('SESE556012579001')).toBe('SE556012579001')
    expect(compactVatNumber('SESL000D')).toBe('SESL000D')
  })
})
