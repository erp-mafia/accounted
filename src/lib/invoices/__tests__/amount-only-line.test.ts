/**
 * A row that prints only its description and amount
 * (lib/invoices/amount-only-line.ts): accepted at one unit without a
 * discount, where the printed amount is the unit price excluding VAT.
 */
import { describe, expect, it } from 'vitest'
import { amountOnlyLineIssue, printsAmountOnly } from '@/lib/invoices/amount-only-line'

describe('amountOnlyLineIssue', () => {
  it('accepts one unit without a discount', () => {
    expect(amountOnlyLineIssue({ amount_only: true, quantity: 1 })).toBeNull()
    expect(amountOnlyLineIssue({ amount_only: true, quantity: 1, discount_percent: 0 })).toBeNull()
    expect(amountOnlyLineIssue({ amount_only: true, quantity: 1, discount_percent: null })).toBeNull()
  })

  it('accepts minus one: a kreditfaktura turns the row around', () => {
    expect(amountOnlyLineIssue({ amount_only: true, quantity: -1 })).toBeNull()
  })

  it('refuses another quantity: the amount would not be the unit price', () => {
    expect(amountOnlyLineIssue({ amount_only: true, quantity: 2 })).toBe('needs_quantity_one')
    expect(amountOnlyLineIssue({ amount_only: true, quantity: 0.5 })).toBe('needs_quantity_one')
    expect(amountOnlyLineIssue({ amount_only: true, quantity: 0 })).toBe('needs_quantity_one')
    expect(amountOnlyLineIssue({ amount_only: true, quantity: null })).toBe('needs_quantity_one')
  })

  it('refuses a discount', () => {
    expect(amountOnlyLineIssue({ amount_only: true, quantity: 1, discount_percent: 10 })).toBe('no_discount')
  })

  it('has nothing to say about a row without the mark or a text row', () => {
    expect(amountOnlyLineIssue({ quantity: 3, discount_percent: 10 })).toBeNull()
    expect(amountOnlyLineIssue({ amount_only: false, quantity: 3 })).toBeNull()
    expect(amountOnlyLineIssue({ amount_only: true, line_type: 'text', quantity: 0 })).toBeNull()
  })
})

describe('printsAmountOnly', () => {
  it('is true for a marked product row that qualifies', () => {
    expect(printsAmountOnly({ amount_only: true, line_type: 'product', quantity: 1 })).toBe(true)
    expect(printsAmountOnly({ amount_only: true, quantity: -1 })).toBe(true)
  })

  it('is false for a marked row that does not qualify: it prints every column', () => {
    expect(printsAmountOnly({ amount_only: true, quantity: 2 })).toBe(false)
    expect(printsAmountOnly({ amount_only: true, quantity: 1, discount_percent: 5 })).toBe(false)
  })

  it('is false without the mark and on a text row', () => {
    expect(printsAmountOnly({ quantity: 1 })).toBe(false)
    expect(printsAmountOnly({ amount_only: null, quantity: 1 })).toBe(false)
    expect(printsAmountOnly({ amount_only: true, line_type: 'text', quantity: 1 })).toBe(false)
  })
})
