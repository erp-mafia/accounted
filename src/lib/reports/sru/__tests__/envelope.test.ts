import { describe, it, expect } from 'vitest'
import { buildInfoSru, sruBlankettType, sruFile, sruPeriodSuffix, sruText } from '../envelope'
import { SruSubmitterAddressError, sruSubmitterAddressProblem } from '../submitter-address'

describe('sruPeriodSuffix (swedish-sru-filing file-format.md §2)', () => {
  it.each([
    ['2025-01-31', 'P1'], ['2025-04-30', 'P1'],
    ['2025-05-31', 'P2'], ['2025-06-30', 'P2'],
    // Both generators answered P2 for July and August: Skatteverket's P3.
    ['2025-07-31', 'P3'], ['2025-08-31', 'P3'],
    ['2025-09-30', 'P4'], ['2025-12-31', 'P4'],
  ])('a räkenskapsår ending %s is %s', (end, suffix) => {
    expect(sruPeriodSuffix(end)).toBe(suffix)
  })

  it('names the income year the räkenskapsår ends in', () => {
    expect(sruBlankettType('INK2R', '2025-06-30')).toBe('INK2R-2025P2')
    expect(sruBlankettType('INK2S', '2024-12-31')).toBe('INK2S-2024P4')
  })
})

describe('sruText', () => {
  it('drops the reserved #, turns line breaks into spaces and caps at 250', () => {
    expect(sruText('A#B\r\nC')).toBe('AB  C')
    expect(sruText('x'.repeat(300))).toHaveLength(250)
  })
})

describe('buildInfoSru', () => {
  const now = new Date('2026-03-01T08:05:07Z') // 09:05:07 in Sweden

  it('writes the posts in the prescribed order, CRLF-terminated', () => {
    const info = buildInfoSru(
      { identity12: '165566778899', name: 'Test AB', addressLine1: 'Gatan 1', postalCode: '111 22', city: 'Stockholm', email: 'a@b.se' },
      now,
    )
    expect(info.split('\r\n')).toEqual([
      '#DATABESKRIVNING_START',
      '#PRODUKT SRU',
      '#SKAPAD 20260301 090507',
      expect.stringMatching(/^#PROGRAM \S+ 1\.0$/),
      '#FILNAMN BLANKETTER.SRU',
      '#DATABESKRIVNING_SLUT',
      '#MEDIELEV_START',
      '#ORGNR 165566778899',
      '#NAMN Test AB',
      '#ADRESS Gatan 1',
      // #POSTNR is the 5-digit postal code (file-format.md §1); INK2 used to
      // write "111 22" as entered.
      '#POSTNR 11122',
      '#POSTORT Stockholm',
      '#EMAIL a@b.se',
      '#MEDIELEV_SLUT',
      '',
    ])
  })

  it('leaves the optional posts out', () => {
    const info = buildInfoSru({ identity12: '000000000000', name: 'X', postalCode: '11122', city: 'Stockholm' }, now)
    expect(info).toContain('#POSTNR 11122\r\n#POSTORT Stockholm\r\n')
    expect(info).not.toContain('#ADRESS')
    expect(info).not.toContain('#EMAIL')
  })

  // #POSTNR and #POSTORT are obligatoriska and "Namn och adressuppgifterna
  // ... används i kvittenser" (Teknisk information om filöverföring): no
  // placeholder such as 00000 or Okänd is ever written.
  it.each([
    [{ postalCode: null, city: null }, 'Företagsuppgifterna saknar postnummer och postort.'],
    [{ postalCode: '11122', city: '  ' }, 'Företagsuppgifterna saknar postort.'],
    [{ postalCode: '', city: 'Stockholm' }, 'Företagsuppgifterna saknar postnummer.'],
    [{ postalCode: '1112', city: 'Stockholm' }, 'Postnumret 1112 i företagsuppgifterna är inte fem siffror.'],
    [{ postalCode: 'SE-111 22', city: 'Stockholm' }, 'Postnumret SE-111 22 i företagsuppgifterna är inte fem siffror.'],
  ])('refuses the address %j instead of writing a placeholder', (address, problem) => {
    expect(() => buildInfoSru({ identity12: '000000000000', name: 'X', ...address }, now)).toThrow(SruSubmitterAddressError)
    expect(() => buildInfoSru({ identity12: '000000000000', name: 'X', ...address }, now)).toThrow(problem)
    expect(sruSubmitterAddressProblem(address)).toContain('Inställningar → Företaget → Företagsuppgifter')
  })

  it('takes a postnummer written with a space', () => {
    expect(sruSubmitterAddressProblem({ postalCode: '111 22', city: 'Stockholm' })).toBeNull()
  })

  it('sanitises the e-mail like every other text post', () => {
    expect(buildInfoSru({ identity12: '1', name: 'X', postalCode: '11122', city: 'Stockholm', email: 'a#b@c.se\n' }, now)).toContain('#EMAIL ab@c.se \r\n')
  })
})

describe('sruFile', () => {
  it('terminates every line with CRLF', () => {
    expect(sruFile(['#A', '#B'])).toBe('#A\r\n#B\r\n')
  })
})
