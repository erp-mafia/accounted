import { describe, expect, it } from 'vitest'
import { companyLine, companyLineNumber, orgNumberOnCard } from '@/lib/onboarding-journey/company-line'

// Invented organisations. The association's and the company's numbers are a
// legal person's (20 or more where a birth date has its month); the person's
// is one of Skatteverket's published test personnummer.
const FORENING = '802400-0000'
const AB = '556036-0793'
const PERSON = '900101-2385'

describe('companyLine', () => {
  it('names a legal person by name, form, number and town', () => {
    expect(
      companyLine({ name: 'Björkdalens Jaktklubb', legalEntityType: 'Ideell förening', orgNumber: FORENING, city: 'Sorsele' }),
    ).toBe('Björkdalens Jaktklubb · Ideell förening · 802400-0000 · Sorsele')
    expect(companyLine({ name: 'Björkdalens Bygg AB', legalEntityType: 'AB', orgNumber: AB, city: 'Sorsele' })).toBe(
      'Björkdalens Bygg AB · Aktiebolag · 556036-0793 · Sorsele',
    )
  })

  it('tells two similar names apart by the form and the number', () => {
    const club = companyLine({ name: 'Björkdalen', legalEntityType: 'Ideell förening', orgNumber: FORENING, city: 'Sorsele' })
    const firm = companyLine({ name: 'Björkdalen', legalEntityType: 'EF', orgNumber: PERSON, city: 'Sorsele' })
    expect(club).not.toBe(firm)
    expect(firm).toBe('Björkdalen · Enskild firma · Sorsele')
  })

  it('prints the number in one form whichever way it is written', () => {
    for (const written of ['8024000000', '802400-0000', '168024000000', '16802400-0000']) {
      expect(companyLine({ legalEntityType: 'Ideell förening', orgNumber: written })).toBe('Ideell förening · 802400-0000')
    }
  })

  it('reads the form as a register names it and as the journey settled it', () => {
    expect(companyLine({ legalEntityType: 'aktiebolag', orgNumber: AB })).toBe('Aktiebolag · 556036-0793')
    expect(companyLine({ legalEntityType: 'ideell_forening', orgNumber: FORENING })).toBe('Ideell förening · 802400-0000')
    expect(companyLine({ legalEntityType: 'enskild_firma', orgNumber: PERSON })).toBe('Enskild firma')
  })

  it('never prints the number of a sole trader, whatever the number looks like', () => {
    for (const form of ['EF', 'Enskild firma', 'enskild näringsidkare', 'enskild_firma']) {
      // Person-shaped, in every written form, and a legal person's number
      // filed under the form by mistake: the form alone leaves it out.
      for (const number of [PERSON, '9001012385', '19900101-2385', '199001012385', AB]) {
        const line = companyLine({ name: 'Anna Berg Snickeri', legalEntityType: form, orgNumber: number, city: 'Sorsele' })
        expect(line).toBe('Anna Berg Snickeri · Enskild firma · Sorsele')
      }
    }
  })

  it('never prints a person-shaped number under a form it does not know', () => {
    for (const form of ['Enskild näringsverksamhet', 'Handelsbolag', 'Okänd form', '', null, undefined]) {
      for (const number of [PERSON, '9001012385', '19900101-2385', '199001012385', '2001010112360001']) {
        const line = companyLine({ name: 'Anna Berg Snickeri', legalEntityType: form, orgNumber: number, city: 'Sorsele' })
        expect(line).toBe('Anna Berg Snickeri · Sorsele')
        expect(line).not.toMatch(/\d{4}/)
      }
    }
  })

  it('never prints a person-shaped number under a legal person\'s form', () => {
    // A register row can carry the wrong form: the number still decides.
    expect(companyLine({ name: 'Berg Snickeri', legalEntityType: 'AB', orgNumber: PERSON })).toBe('Berg Snickeri · Aktiebolag')
  })

  it('prints a legal person\'s number under a form it does not know', () => {
    expect(companyLine({ name: 'Björkdalens Byalag', legalEntityType: 'Samfällighetsförening', orgNumber: FORENING })).toBe(
      'Björkdalens Byalag · 802400-0000',
    )
    expect(companyLine({ name: 'Björkdalens Byalag', legalEntityType: null, orgNumber: FORENING, city: 'Sorsele' })).toBe(
      'Björkdalens Byalag · 802400-0000 · Sorsele',
    )
  })

  it('leaves out what is missing without leaving a separator behind', () => {
    expect(companyLine({ name: 'Björkdalens Jaktklubb', legalEntityType: 'Ideell förening', orgNumber: FORENING, city: null })).toBe(
      'Björkdalens Jaktklubb · Ideell förening · 802400-0000',
    )
    expect(companyLine({ name: 'Björkdalens Jaktklubb', orgNumber: null, city: '  ' })).toBe('Björkdalens Jaktklubb')
    expect(companyLine({ name: ' Björkdalens Jaktklubb ', city: ' Sorsele ' })).toBe('Björkdalens Jaktklubb · Sorsele')
    expect(companyLine({ legalEntityType: 'Ideell förening', orgNumber: FORENING, city: 'Sorsele' })).toBe(
      'Ideell förening · 802400-0000 · Sorsele',
    )
    expect(companyLine({})).toBe('')
  })

  it('ends with what else the register says', () => {
    const company = { legalEntityType: 'AB', orgNumber: AB, city: 'Lund' }
    expect(companyLine({ ...company, note: 'Saknar registrering' })).toBe('Aktiebolag · 556036-0793 · Lund · Saknar registrering')
    expect(companyLine({ ...company, note: null })).toBe('Aktiebolag · 556036-0793 · Lund')
  })

  it('prints nothing for a value that is not a Swedish number', () => {
    expect(companyLine({ name: 'Björkdalen', orgNumber: 'SE802400000001' })).toBe('Björkdalen')
    expect(companyLine({ name: 'Björkdalen', orgNumber: '12345' })).toBe('Björkdalen')
  })
})

describe('companyLineNumber', () => {
  it("prints a legal person's number in the one form", () => {
    expect(companyLineNumber({ legalEntityType: 'AB', orgNumber: '5560360793' })).toBe('556036-0793')
    expect(companyLineNumber({ legalEntityType: 'Samfällighetsförening', orgNumber: FORENING })).toBe('802400-0000')
  })

  it("prints nothing for a sole trader, whose firm the BankID list names by personnummer and serial", () => {
    for (const form of ['EF', 'Enskild firma', 'Enskild näringsverksamhet', null]) {
      for (const number of ['1990010123850001', '199001012385', '9001012385', PERSON]) {
        expect(companyLineNumber({ legalEntityType: form, orgNumber: number })).toBeNull()
      }
    }
  })
})

describe('orgNumberOnCard', () => {
  it("shows a person's birth date and never the last four digits", () => {
    expect(orgNumberOnCard(PERSON)).toEqual({ personal: true, text: '900101-XXXX' })
    expect(orgNumberOnCard('9001012385')).toEqual({ personal: true, text: '900101-XXXX' })
    expect(orgNumberOnCard('19900101-2385')).toEqual({ personal: true, text: '19900101-XXXX' })
  })

  it("shows a legal person's number as it was given", () => {
    expect(orgNumberOnCard(AB)).toEqual({ personal: false, text: AB })
    expect(orgNumberOnCard('5560360793')).toEqual({ personal: false, text: '5560360793' })
  })
})
