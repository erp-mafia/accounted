import { describe, expect, it } from 'vitest'
import { withoutAmountlessLines } from '../lines-without-amount'

const line = (description: string, lineTotal: unknown) => ({ description, quantity: 1, unitPrice: null, lineTotal, vatRate: 25, accountSuggestion: null })
const answer = (lineItems: unknown[], subtotal: unknown = 150) => ({ supplier: { name: 'Testbolaget AB' }, lineItems, totals: { subtotal, vatAmount: 37.5, total: 187.5 } })

describe('withoutAmountlessLines', () => {
  it('leaves an answer alone when every row has an amount', () => {
    const whole = answer([line('Papper', 100), line('Pennor', 50)], 999)
    expect(withoutAmountlessLines(whole)).toEqual({ answer: whole, dropped: 0 })
  })

  it('drops a comment row and keeps the rows that add up to the subtotal', () => {
    const { answer: read, dropped } = withoutAmountlessLines(answer([line('Er referens: Anna', null), line('Papper', 100), line('Pennor', 50)]))
    expect(dropped).toBe(1)
    expect(read).toMatchObject({ supplier: { name: 'Testbolaget AB' }, totals: { total: 187.5 }, lineItems: [{ description: 'Papper' }, { description: 'Pennor' }] })
  })

  it('counts a row whose amount was left out as one without an amount', () => {
    const { lineTotal: _left, ...without } = line('Rubrik', 0)
    expect(withoutAmountlessLines(answer([without, line('Papper', 150)]))).toMatchObject({ dropped: 1, answer: { lineItems: [{ description: 'Papper' }] } })
  })

  it('allows for the rounding of each row', () => {
    expect(withoutAmountlessLines(answer([line('Rubrik', null), line('A', 100.02), line('B', 50.01)]))).toMatchObject({ dropped: 1 })
  })

  it('offers no rows when an amount is missing among them, or the subtotal is not known', () => {
    for (const subtotal of [400, null]) {
      const { answer: read, dropped } = withoutAmountlessLines(answer([line('Papper', 100), line('Oläslig', null), line('Pennor', 50)], subtotal))
      expect(read).toMatchObject({ lineItems: [], totals: { total: 187.5 } })
      expect(dropped).toBe(3)
    }
  })

  it('leaves a malformed amount for the schema to refuse', () => {
    const malformed = answer([line('Papper', '100 kr')])
    expect(withoutAmountlessLines(malformed)).toEqual({ answer: malformed, dropped: 0 })
  })

  it('leaves what is not an answer alone', () => {
    for (const value of [null, 'x', [], {}, { lineItems: 'none' }]) expect(withoutAmountlessLines(value)).toEqual({ answer: value, dropped: 0 })
  })
})
