/**
 * SFL 34 kap. 3 §: "Den som är skyldig att lämna kontrolluppgift [...] ska
 * senast den 31 januari året närmast efter det år som kontrolluppgiften
 * gäller informera den som uppgiften avser om de uppgifter som lämnas i
 * kontrolluppgiften." One page per recipient, with the fields the file
 * states for them, and nothing the file does not state.
 */
import { describe, expect, it } from 'vitest'
import { ku20Statements, ku31Statements } from '../ku-statements'
import { renderKuStatementsPdf } from '../ku-statements-pdf'

describe('ku31Statements', () => {
  const recipients = [
    { name: 'Anna Ek', identity: 'XXXXXXXX-1231', reported_amount: 61_001, reported: true },
    { name: 'Holding AB', identity: '5560000001', reported_amount: 0, reported: false },
  ]

  it('gives each reported recipient 203, 574 and 061 in a fåmansföretag, and nobody the file leaves out', () => {
    const [anna, ...rest] = ku31Statements({ income_year: 2026, famansforetag: true, recipients })
    expect(rest).toEqual([])
    expect(anna).toMatchObject({ form: 'KU31', income_year: 2026, recipient_name: 'Anna Ek', recipient_identity: 'XXXXXXXX-1231' })
    expect(anna!.fields).toEqual([
      { code: '203', label: 'Inkomstår', value: '2026' },
      { code: '574', label: 'Utdelning, bruttobelopp', value: '61 001 kr' },
      { code: '061', label: 'Inkomsttagaren är delägare, närstående (m.fl.) i fåmansföretag', value: 'Ja' },
    ])
  })

  it('states 062 when the company is not a fåmansföretag', () => {
    const [anna] = ku31Statements({ income_year: 2026, famansforetag: false, recipients })
    expect(anna!.fields.map((f) => f.code)).toEqual(['203', '574', '062'])
  })
})

describe('ku20Statements', () => {
  it('states 503, 001 when tax was withheld and 061 for a delägare, as the file does', () => {
    const [anna, bo] = ku20Statements({
      income_year: 2026,
      recipients: [
        { name: 'Anna Ek', identity: 'XXXXXXXX-1231', reported_interest: 8_000, reported_tax: 2_400, delagare: true },
        { name: 'Bo Ek', identity: 'XXXXXXXX-2342', reported_interest: 1_200, reported_tax: 0, delagare: false },
      ],
    })
    expect(anna!.fields.map((f) => [f.code, f.value])).toEqual([
      ['203', '2026'],
      ['503', '8 000 kr'],
      ['001', '2 400 kr'],
      ['061', 'Ja'],
    ])
    // The file writes neither 001 at 0 nor 061 for a lender who is not a delägare.
    expect(bo!.fields.map((f) => f.code)).toEqual(['203', '503'])
  })
})

describe('renderKuStatementsPdf', () => {
  it('renders a PDF with a page per recipient', async () => {
    const statements = ku20Statements({
      income_year: 2026,
      recipients: [
        { name: 'Anna Ek', identity: 'XXXXXXXX-1231', reported_interest: 8_000, reported_tax: 2_400, delagare: true },
        { name: 'Bo Ek', identity: 'XXXXXXXX-2342', reported_interest: 1_200, reported_tax: 0, delagare: false },
      ],
    })
    const pdf = await renderKuStatementsPdf({ company: { name: 'Exempel AB', org_number: '5560000001' }, statements, generated_at: '2027-01-10' })
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(pdf.toString('latin1').match(/\/Type \/Page\b/g)).toHaveLength(2)
  })
})
