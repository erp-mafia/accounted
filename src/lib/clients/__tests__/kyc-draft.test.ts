import { describe, expect, it } from 'vitest'
import type { RegisterFacts } from '@/lib/company-lookup/register-facts'
import { drawsAttention, ownerShare, reasonSentences, shortBusiness, suggestedAssignmentKey } from '../kyc-draft'

const FACTS: RegisterFacts = {
  name: 'Exempel AB',
  org_number: '5560360793',
  active: true,
  business: 'Bolaget ska bedriva konsultverksamhet inom IT samt därmed förenlig verksamhet.',
  signatories: null,
  remarks: [],
  people: [],
  beneficial_owners: { statement: null, registered_on: null, owners: [{ name: 'Anna Ägare', extent: 'Mer än 75 %' }] },
}
const keys = (input: Parameters<typeof reasonSentences>[0]) => reasonSentences(input).map((s) => s.key)

describe('shortBusiness', () => {
  it('drops the phrases nearly every registration carries', () => {
    expect(shortBusiness(FACTS.business)).toBe('Konsultverksamhet inom IT')
    expect(shortBusiness('Föremålet för bolagets verksamhet är att bedriva handel med sportartiklar och därmed förenlig verksamhet')).toBe('Handel med sportartiklar')
    expect(shortBusiness('Bolaget skall äga och förvalta fast egendom, samt idka därmed förenlig verksamhet.')).toBe('Äga och förvalta fast egendom')
    expect(shortBusiness('Café och servering')).toBe('Café och servering')
  })

  it('leaves a long or missing registration to the register itself', () => {
    expect(shortBusiness(`Bolaget ska bedriva ${'handel, '.repeat(40)}`)).toBeNull()
    expect(shortBusiness(null)).toBeNull()
    expect(shortBusiness('  ')).toBeNull()
  })
})

describe('ownerShare', () => {
  it("reads the register's bands, and nothing it words another way", () => {
    expect(ownerShare('Mer än 50 % till och med 75 %')).toEqual({ from: '50', to: '75' })
    expect(ownerShare('Mer än 75 %')).toEqual({ from: '75', to: null })
    expect(ownerShare('Kontroll genom avtal')).toBeNull()
    expect(ownerShare(null)).toBeNull()
  })
})

describe('reasonSentences', () => {
  it('puts the facts in words, and never a view of the risk', () => {
    expect(reasonSentences({ facts: FACTS, pep: 'no', answeredBy: 'Anna Ägare' })).toEqual([
      { key: 'kyc_reason_business', values: { business: 'Konsultverksamhet inom IT' } },
      { key: 'kyc_reason_owners', values: { count: 1 } },
      { key: 'kyc_reason_pep_no_answered', values: { name: 'Anna Ägare' } },
      { key: 'kyc_reason_remarks_none' },
    ])
  })

  it('says what stands out: no owner, a yes, an inactive company, remarks', () => {
    const facts = { ...FACTS, active: false, remarks: [{ text: 'Konkurs inledd.', date: '2026-05-01' }, { text: 'Likvidation', date: null }], beneficial_owners: { ...FACTS.beneficial_owners, owners: [] } }
    const said = reasonSentences({ facts, pep: 'yes', answeredBy: null })
    expect(said.map((s) => s.key)).toEqual(['kyc_reason_business', 'kyc_reason_owners_none', 'kyc_reason_pep_yes', 'kyc_reason_not_active', 'kyc_reason_remarks'])
    expect(said.at(-1)).toMatchObject({ values: { remarks: 'Konkurs inledd, Likvidation' } })
  })

  it('claims no clean record when the register did not answer about the status', () => {
    expect(keys({ facts: { ...FACTS, remarks: null }, pep: 'no', answeredBy: null })).toEqual(['kyc_reason_business', 'kyc_reason_owners', 'kyc_reason_pep_no'])
  })

  it('writes nothing before the registers are read and the question is answered', () => {
    expect(keys({ facts: null, pep: 'no', answeredBy: 'Anna Ägare' })).toEqual([])
    expect(keys({ facts: FACTS, pep: '', answeredBy: null })).toEqual([])
  })
})

describe('drawsAttention', () => {
  it('names the first thing that asks for a word from the byrå', () => {
    expect(drawsAttention({ facts: FACTS, pep: 'no' })).toBeNull()
    expect(drawsAttention({ facts: { ...FACTS, remarks: [{ text: 'Har aldrig varit verksam', date: null }] }, pep: 'no' })).toBe('company')
    expect(drawsAttention({ facts: { ...FACTS, beneficial_owners: { ...FACTS.beneficial_owners, owners: [] } }, pep: 'no' })).toBe('owners')
    expect(drawsAttention({ facts: null, pep: 'yes' })).toBe('pep')
    expect(drawsAttention({ facts: null, pep: 'no' })).toBeNull()
  })
})

describe('suggestedAssignmentKey', () => {
  it('follows what the client company is set up for', () => {
    expect(suggestedAssignmentKey({ vat: true, salaries: true })).toBe('kyc_assignment_vat_salaries')
    expect(suggestedAssignmentKey({ vat: true, salaries: false })).toBe('kyc_assignment_vat')
    expect(suggestedAssignmentKey({ vat: false, salaries: true })).toBe('kyc_assignment_salaries')
    expect(suggestedAssignmentKey({ vat: false, salaries: false })).toBe('kyc_assignment_books')
  })
})
