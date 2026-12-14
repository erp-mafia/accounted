/**
 * The K10 underlag PDF's note on the takbelopp states the law's scope: IL 57
 * kap. 20 a § counts the dividend the owner "och närstående, som inräknas i
 * samma närståendekrets" took up in tjänst "från ett företag", and
 * Skatteverket (Utdelning från ditt fåmansföretag): "regeln gäller per år och
 * företag". It used to say the opposite: per person across every
 * fåmansföretag.
 */
import { describe, expect, it } from 'vitest'
import { computeK10 } from '../k10-math'
import { k10Parameters } from '../k10-parameters'
import { K10UnderlagPDF, type K10PdfData } from '../pdf'

/** The text of a react-pdf element tree, children in order. */
function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  const props = (node as { props?: { children?: unknown } }).props
  return props ? textOf(props.children) : ''
}

describe('K10UnderlagPDF', () => {
  it('says the takbelopp is for the owner and the närstående together, per company and year', () => {
    const fig = (amount: number) => ({ amount, source: 'owner' as const, detail_sv: '' })
    const result = computeK10({
      params: k10Parameters(2026)!,
      shares_at_start: 1_000,
      total_shares_at_start: 1_000,
      other_holdings_pct: null,
      payroll_base: fig(0),
      own_pay: fig(0),
      cost_basis: fig(25_000),
      saved_dividend_space: fig(0),
      dividend: fig(0),
    })
    const data = {
      company: { name: 'Exempel AB', org_number: null },
      year: { income_year: 2026, famansforetag: { value: true, confirmed: true }, total_shares_at_start: 1_000 },
      owner: { name: 'Anna Ek', identity: null, shares_at_start: 1_000, qualified: { value: true, source: 'owner' }, result, blankett: null, warnings: [] },
      generated_at: '2027-01-10',
    } as unknown as K10PdfData
    const text = textOf(K10UnderlagPDF({ data })).replace(/\s+/g, ' ')
    expect(text).toContain('gäller per år och företag för dig och dina närstående tillsammans (57 kap. 20 a § IL)')
    expect(text).toContain('har en närstående också tagit upp utdelning från bolaget i tjänst under året, minskar det vad du kan ta upp i tjänst')
    expect(text).not.toContain('all utdelning från fåmansföretag')
  })
})
