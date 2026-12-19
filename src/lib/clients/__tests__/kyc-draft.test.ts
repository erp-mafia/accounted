import { describe, expect, it } from 'vitest'
import type { RegisterFacts } from '@/lib/company-lookup/register-facts'
import { abroadPercent, cashStandsOut, drawsAttention, ownerShare, reasonSentences, shortBusiness, suggestedAssignmentKey } from '../kyc-draft'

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
    expect(reasonSentences({ facts: FACTS, pep: 'no', answeredBy: 'Anna Ägare', books: null })).toEqual([
      { key: 'kyc_reason_business', values: { business: 'Konsultverksamhet inom IT' } },
      { key: 'kyc_reason_owners', values: { count: 1 } },
      { key: 'kyc_reason_pep_no_answered', values: { name: 'Anna Ägare' } },
      { key: 'kyc_reason_remarks_none' },
    ])
  })

  it('says what stands out: no owner, a yes, an inactive company, remarks', () => {
    const facts = { ...FACTS, active: false, remarks: [{ text: 'Konkurs inledd.', date: '2026-05-01' }, { text: 'Likvidation', date: null }], beneficial_owners: { ...FACTS.beneficial_owners, owners: [] } }
    const said = reasonSentences({ facts, pep: 'yes', answeredBy: null, books: null })
    expect(said.map((s) => s.key)).toEqual(['kyc_reason_business', 'kyc_reason_owners_none', 'kyc_reason_pep_yes', 'kyc_reason_not_active', 'kyc_reason_remarks'])
    expect(said.at(-1)).toMatchObject({ values: { remarks: 'Konkurs inledd, Likvidation' } })
  })

  it('claims no clean record when the register did not answer about the status', () => {
    expect(keys({ facts: { ...FACTS, remarks: null }, pep: 'no', answeredBy: null, books: null })).toEqual(['kyc_reason_business', 'kyc_reason_owners', 'kyc_reason_pep_no'])
  })

  it('writes nothing before the registers are read and the question is answered', () => {
    expect(keys({ facts: null, pep: 'no', answeredBy: 'Anna Ägare', books: null })).toEqual([])
    expect(keys({ facts: FACTS, pep: '', answeredBy: null, books: null })).toEqual([])
  })
})

describe('drawsAttention', () => {
  it('names the first thing that asks for a word from the byrå', () => {
    expect(drawsAttention({ facts: FACTS, pep: 'no', books: null })).toBeNull()
    expect(drawsAttention({ facts: { ...FACTS, remarks: [{ text: 'Har aldrig varit verksam', date: null }] }, pep: 'no', books: null })).toBe('company')
    expect(drawsAttention({ facts: { ...FACTS, beneficial_owners: { ...FACTS.beneficial_owners, owners: [] } }, pep: 'no', books: null })).toBe('owners')
    expect(drawsAttention({ facts: null, pep: 'yes', books: null })).toBe('pep')
    expect(drawsAttention({ facts: null, pep: 'no', books: null })).toBeNull()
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

describe('the books', () => {
  const BOOKS = { from: '2026-01-01', to: '2026-12-19', sales: 1_100_000, sales_abroad: 0, cash_in: 0 }

  it('say how much cash and how much abroad, after what the registers said', () => {
    expect(keys({ facts: FACTS, pep: 'no', answeredBy: null, books: BOOKS }).slice(-2)).toEqual(['kyc_reason_remarks_none', 'kyc_reason_cash_none'])
    const said = reasonSentences({ facts: FACTS, pep: 'no', answeredBy: null, books: { ...BOOKS, cash_in: 411_999.6, sales_abroad: 132_000 } })
    expect(said.slice(-2)).toEqual([
      { key: 'kyc_reason_cash', values: { amount: expect.stringMatching(/^412\s000\skr$/) } },
      { key: 'kyc_reason_abroad', values: { percent: 12 } },
    ])
  })

  it('draw the eye from a tenth of the sales in cash, after everything the registers say', () => {
    expect(cashStandsOut({ ...BOOKS, cash_in: 109_999 })).toBe(false)
    expect(cashStandsOut({ ...BOOKS, cash_in: 110_000 })).toBe(true)
    expect(cashStandsOut({ ...BOOKS, sales: 0, cash_in: 500 })).toBe(true)
    expect(cashStandsOut({ ...BOOKS, sales: 0 })).toBe(false)
    const cash = { ...BOOKS, cash_in: 500_000 }
    expect(drawsAttention({ facts: FACTS, pep: 'no', books: cash })).toBe('cash')
    expect(drawsAttention({ facts: { ...FACTS, active: false }, pep: 'no', books: cash })).toBe('company')
  })

  it('never round a sale abroad down to none, or past all of it', () => {
    expect(abroadPercent({ ...BOOKS, sales_abroad: 10 })).toBe(1)
    expect(abroadPercent({ ...BOOKS, sales_abroad: 1_200_000 })).toBe(100)
    expect(abroadPercent(BOOKS)).toBeNull()
    expect(abroadPercent({ ...BOOKS, sales: -5, sales_abroad: 10 })).toBeNull()
  })
})
