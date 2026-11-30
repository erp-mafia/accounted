import { describe, expect, it } from 'vitest'
import { formatCounterpartyName } from '../counterparty-template-format'

describe('formatCounterpartyName', () => {
  it('capitalizes words and upper-cases company suffixes', () => {
    expect(formatCounterpartyName('telia sverige ab')).toBe('Telia Sverige AB')
  })

  it('keeps joining words lower case inside the name', () => {
    expect(formatCounterpartyName('webbutik skärm och tillbehör')).toBe('Webbutik Skärm och Tillbehör')
    expect(formatCounterpartyName('taxi resa till kundmöte')).toBe('Taxi Resa till Kundmöte')
    expect(formatCounterpartyName('bröderna berg & söner hb')).toBe('Bröderna Berg & Söner HB')
  })

  it('still capitalizes a joining word that starts the name', () => {
    expect(formatCounterpartyName('i love coffee ab')).toBe('I Love Coffee AB')
  })
})
