import { describe, expect, it } from 'vitest'
import { fileOrgNumber, KU31_NAMESPACE, luhnValid } from '../../capital/ku31-xml'
import { buildKu20Xml, KU20_BLANKETT_NUMBER, Ku20ValidationError, validateKu20File, type Ku20FileInput, type Ku20Recipient } from '../ku20-xml'

/** Append the Luhn check digit to nine digits. */
function withCheck(nine: string): string {
  for (let d = 0; d <= 9; d += 1) if (luhnValid(`${nine}${d}`)) return `${nine}${d}`
  throw new Error('no check digit')
}

const ORG = withCheck('556000000')
const PERSON_1 = `19${withCheck('800101123')}`
const PERSON_2 = `19${withCheck('750615234')}`
const SAMORDNING = `19${withCheck('900171456')}`

function recipient(over: Partial<Ku20Recipient> = {}): Ku20Recipient {
  return { specification_number: 1, identity: PERSON_1, first_name: 'Anna', last_name: 'Ek', street: null, postal_code: null, city: null, interest: 8_000, tax_withheld: 2_400, delagare: true, ...over }
}

function file(over: Partial<Ku20FileInput> = {}): Ku20FileInput {
  return {
    income_year: 2026,
    payer_org_number: ORG,
    payer_name: 'Exempel AB',
    contact: { name: 'Anna Ek', phone: '+46701234567', email: 'anna@exempel.se' },
    created_at: '2027-01-10T09:30:00',
    program_name: 'Accounted',
    recipients: [recipient()],
    ...over,
  }
}

function blocks(xml: string): string[] {
  return xml.split('<ku:KU20>').slice(1).map((b) => b.split('</ku:KU20>')[0]!)
}

describe('buildKu20Xml', () => {
  it('writes one blankett 2323 per recipient with fields 001, 061, 203, 503 and 570, in the KU31 envelope', () => {
    const xml = buildKu20Xml(file({ recipients: [recipient(), recipient({ specification_number: 2, identity: PERSON_2, first_name: 'Bo', last_name: 'Ek', tax_withheld: 0, delagare: false, interest: 1_200 })] }))
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="no"?>')).toBe(true)
    expect(xml).toContain(`xmlns="${KU31_NAMESPACE}"`)
    expect(xml.match(new RegExp(`<ku:Blankett nummer="${KU20_BLANKETT_NUMBER}">`, 'g'))).toHaveLength(2)
    expect(KU20_BLANKETT_NUMBER).toBe('2323')
    const [first, second] = blocks(xml)
    expect(first).toContain('<ku:AvdragenSkatt faltkod="001">2400</ku:AvdragenSkatt>')
    expect(first).toContain('<ku:Delagare faltkod="061">1</ku:Delagare>')
    expect(first).toContain('<ku:Inkomstar faltkod="203">2026</ku:Inkomstar>')
    expect(first).toContain('<ku:RanteinkomstEjKonto faltkod="503">8000</ku:RanteinkomstEjKonto>')
    expect(first).toContain('<ku:Specifikationsnummer faltkod="570">1</ku:Specifikationsnummer>')
    expect(first).toContain(`<ku:Inkomsttagare faltkod="215">${PERSON_1}</ku:Inkomsttagare>`)
    expect(first).toContain(`<ku:UppgiftslamnarId faltkod="201">${fileOrgNumber(ORG)}</ku:UppgiftslamnarId>`)
    // No tax withheld and not a delägare: neither 001 nor 061 is written; 502 never is (control 071).
    expect(second).not.toContain('faltkod="001"')
    expect(second).not.toContain('faltkod="061"')
    expect(xml).not.toContain('faltkod="502"')
    expect(xml).not.toContain('faltkod="500"')
    expect(xml.trim().endsWith('</Skatteverket>')).toBe(true)
  })

  it('a samordningsnummer carries name and address (controls 142-146)', () => {
    const issues = validateKu20File(file({ recipients: [recipient({ identity: SAMORDNING })] }))
    expect(issues.map((i) => i.code)).toEqual(['KU20_ADDRESS_REQUIRED'])
    const xml = buildKu20Xml(file({ recipients: [recipient({ identity: SAMORDNING, street: 'Storgatan 1', postal_code: '11122', city: 'Stockholm' })] }))
    expect(xml).toContain('<ku:Gatuadress faltkod="218">Storgatan 1</ku:Gatuadress>')
  })

  it('refuses a file with an invalid identity, tax above the interest, a duplicate specification number or no contact', () => {
    const issues = validateKu20File(
      file({
        contact: { name: '', phone: '', email: 'nope' },
        recipients: [recipient({ identity: '191212121213' }), recipient({ tax_withheld: 9_000 })],
      }),
    )
    expect(issues.map((i) => i.code).sort()).toEqual(
      ['KU20_CONTACT_EMAIL', 'KU20_CONTACT_NAME', 'KU20_CONTACT_PHONE', 'KU20_IDENTITY_INVALID', 'KU20_SPECIFICATION_DUPLICATE', 'KU20_TAX'].sort(),
    )
    expect(() => buildKu20Xml(file({ recipients: [] }))).toThrow(Ku20ValidationError)
  })
})

describe('buildKu20Xml: borttag (field 205)', () => {
  it('withdraws a filed kontrolluppgift first, with 203, 205, 570, 215 and 201 only', () => {
    const xml = buildKu20Xml(file({ recipients: [recipient({ specification_number: 2, identity: PERSON_2 })], withdrawals: [{ identity: PERSON_1, specification_number: 1 }] }))
    const [first, second] = blocks(xml)
    expect(first).toContain('<ku:Borttag faltkod="205">1</ku:Borttag>')
    expect(first).toContain(`<ku:Inkomsttagare faltkod="215">${PERSON_1}</ku:Inkomsttagare>`)
    expect(first).toContain(`<ku:UppgiftslamnarId faltkod="201">${fileOrgNumber(ORG)}</ku:UppgiftslamnarId>`)
    for (const absent of ['NamnUppgiftslamnare', 'Delagare', 'RanteinkomstEjKonto', 'AvdragenSkatt', 'Fornamn']) expect(first).not.toContain(absent)
    expect(second).toContain('<ku:RanteinkomstEjKonto faltkod="503">8000</ku:RanteinkomstEjKonto>')
  })

  it('a file of borttag only is valid; one the file also reports is refused', () => {
    expect(validateKu20File(file({ recipients: [], withdrawals: [{ identity: PERSON_1, specification_number: 1 }] }))).toEqual([])
    expect(blocks(buildKu20Xml(file({ recipients: [], withdrawals: [{ identity: PERSON_1, specification_number: 1 }] })))).toHaveLength(1)
    expect(validateKu20File(file({ withdrawals: [{ identity: PERSON_1, specification_number: 1 }] })).map((i) => i.code)).toEqual(['KU20_BORTTAG_DUPLICATE'])
    expect(validateKu20File(file({ recipients: [], withdrawals: [] })).map((i) => i.code)).toContain('KU20_NO_RECIPIENTS')
  })
})

/**
 * A recipient living abroad. Skatteverket: "För alla utomlands bosatta
 * personer [...] ska Förnamn (FK216) och Efternamn (FK217), Gatuadress
 * (FK218), Postnummer (FK219), Postort (FK220) och Landskod för postort
 * (FK221) anges på KU", and "Du ska alltid fylla i TIN för den som är
 * obegränsat skattskyldig i Sverige och som bor i ett annat land" (field 252,
 * with Landskod TIN 076: controls 045 and 066; SFF 11 c §).
 */
describe('buildKu20Xml: a recipient living abroad', () => {
  const abroad = (over: Partial<Ku20Recipient> = {}) =>
    recipient({ street: 'Storgata 1', postal_code: '0155', city: 'Oslo', country: 'NO', tin: '01017012345', tin_country: 'NO', ...over })

  it('states name, address, the country of the address (221) and the TIN with its country (252, 076), even with a personnummer', () => {
    const [block] = blocks(buildKu20Xml(file({ recipients: [abroad()] })))
    expect(block).toContain(`<ku:Inkomsttagare faltkod="215">${PERSON_1}</ku:Inkomsttagare>`)
    expect(block).toContain('<ku:Fornamn faltkod="216">Anna</ku:Fornamn>')
    expect(block).toContain('<ku:Efternamn faltkod="217">Ek</ku:Efternamn>')
    expect(block).toContain('<ku:Gatuadress faltkod="218">Storgata 1</ku:Gatuadress>')
    expect(block).toContain('<ku:Postnummer faltkod="219">0155</ku:Postnummer>')
    expect(block).toContain('<ku:Postort faltkod="220">Oslo</ku:Postort>')
    expect(block).toContain('<ku:LandskodPostort faltkod="221">NO</ku:LandskodPostort>')
    expect(block).toContain('<ku:TIN faltkod="252">01017012345</ku:TIN>')
    expect(block).toContain('<ku:LandskodTIN faltkod="076">NO</ku:LandskodTIN>')
  })

  it('keeps a recipient in Sweden as before: no address, no 221 and no TIN', () => {
    for (const country of [null, 'SE']) {
      const [block] = blocks(buildKu20Xml(file({ recipients: [recipient({ country })] })))
      expect(block).not.toContain('faltkod="218"')
      expect(block).not.toContain('faltkod="221"')
      expect(block).not.toContain('faltkod="252"')
    }
  })

  it('refuses a recipient abroad without the address, the names or the TIN', () => {
    const codes = (r: Ku20Recipient) => validateKu20File(file({ recipients: [r] })).map((i) => i.code)
    expect(codes(abroad({ street: null }))).toEqual(['KU20_ADDRESS_REQUIRED'])
    expect(codes(abroad({ first_name: null, last_name: null }))).toEqual(['KU20_NAME_REQUIRED'])
    expect(codes(abroad({ tin: null, tin_country: null }))).toEqual(['KU20_TIN_REQUIRED'])
  })

  it('takes a TIN only with the country that issued it (controls 045 and 066)', () => {
    const codes = (r: Ku20Recipient) => validateKu20File(file({ recipients: [r] })).map((i) => i.code)
    expect(codes(abroad({ tin_country: null }))).toEqual(['KU20_TIN_COUNTRY_REQUIRED'])
    expect(codes(abroad({ tin: null }))).toEqual(['KU20_TIN_REQUIRED'])
    expect(codes(recipient({ tin_country: 'NO' }))).toEqual(['KU20_TIN_REQUIRED'])
    expect(codes(abroad({ tin: 'X'.repeat(21) }))).toEqual(['KU20_TIN_INVALID'])
  })

  it("takes only Skatteverket's landskoder (gm:LandskodTYPE) for 221 and 076", () => {
    const codes = (r: Ku20Recipient) => validateKu20File(file({ recipients: [r] })).map((i) => i.code)
    // Two letters the schema does not list fail the whole file.
    expect(codes(abroad({ country: 'QQ' }))).toEqual(['KU20_COUNTRY_INVALID'])
    expect(codes(abroad({ tin_country: 'QQ' }))).toEqual(['KU20_TIN_COUNTRY_REQUIRED'])
    // Its own codes beyond ISO 3166 are taken, in any case.
    expect(codes(abroad({ country: 'xk', tin_country: 'XX' }))).toEqual([])
  })
})
