import { describe, expect, it } from 'vitest'
import { isValidElement, type ReactNode } from 'react'
import { StockCountPDF, STOCK_COUNT_HONOUR_STATEMENT, type StockCountPdfInput } from '../pdf'

/** Every text the PDF's element tree carries, in order. */
function textsOf(node: ReactNode): string[] {
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  if (Array.isArray(node)) return node.flatMap(textsOf)
  if (isValidElement<{ children?: ReactNode }>(node)) return textsOf(node.props.children)
  return []
}

const input: StockCountPdfInput = {
  companyName: 'Testbolaget AB',
  orgNumber: '556000-0100',
  periodStart: '2026-01-01',
  periodEnd: '2026-12-31',
  balanceDate: '2026-12-31',
  countDate: '2026-12-31',
  rollForwardNote: null,
  note: null,
  rows: [{ position: 1, description: 'Skruv', category: 'goods_for_resale', unit: 'st', quantity: 10, unit_cost: 5, write_down_percent: 0, value: 50 }],
  totals: [{ category: 'goods_for_resale', cost: 50, write_down: 0, value: 50, rows: 1 }],
  totalValue: 50,
  signedBy: null,
  signedOn: null,
  generatedAt: '2027-01-02',
}

describe('the inventeringslista PDF (LIV 1955:257)', () => {
  it('carries the försäkran 2 § asks for: på heder och samvete that no lagertillgång was left out', () => {
    expect(STOCK_COUNT_HONOUR_STATEMENT).toContain('på heder och samvete')
    expect(STOCK_COUNT_HONOUR_STATEMENT).toContain('ingen lagertillgång har undantagits vid inventeringen')
    const text = textsOf(StockCountPDF({ input })).join('')
    expect(text).toContain(STOCK_COUNT_HONOUR_STATEMENT)
    expect(text).toContain('lag (1955:257) om inventering av varulager för inkomstbeskattningen')
  })

  it('keeps the försäkran on the signed copy', () => {
    const text = textsOf(StockCountPDF({ input: { ...input, signedBy: 'Anna Ek', signedOn: '2027-01-03' } })).join('')
    expect(text).toContain(STOCK_COUNT_HONOUR_STATEMENT)
    expect(text).toContain('Undertecknad av Anna Ek')
  })
})
