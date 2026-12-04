/**
 * A row that prints only its description and amount
 * (lib/invoices/amount-only-line.ts): accepted at one unit without a
 * discount, where the printed amount is the unit price excluding VAT.
 */
import { describe, expect, it } from 'vitest'
import {
  amountOnlyIssueField,
  amountOnlyLineIssue,
  canMarkAmountOnly,
  printsAmountOnly,
} from '@/lib/invoices/amount-only-line'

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

  it('refuses goods: ML 17 kap 24 § p.7 asks for the quantity of a vara', () => {
    expect(amountOnlyLineIssue({ amount_only: true, quantity: 1 }, 'vara')).toBe('goods')
    expect(amountOnlyLineIssue({ amount_only: true, quantity: 1 }, 'tjanst')).toBeNull()
    // No article: no goods signal, treated as a service.
    expect(amountOnlyLineIssue({ amount_only: true, quantity: 1 }, null)).toBeNull()
  })

  it('names the field each issue is reported on', () => {
    expect(amountOnlyIssueField('needs_quantity_one')).toBe('quantity')
    expect(amountOnlyIssueField('no_discount')).toBe('discount_percent')
    expect(amountOnlyIssueField('goods')).toBe('amount_only')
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

describe('printsAmountOnly on a följesedel and for goods', () => {
  it('keeps the delivered quantity on a delivery note', () => {
    expect(printsAmountOnly({ amount_only: true, quantity: 1 }, 'delivery_note')).toBe(false)
    expect(printsAmountOnly({ amount_only: true, quantity: 1 }, 'invoice')).toBe(true)
    expect(printsAmountOnly({ amount_only: true, quantity: 1 }, 'quote')).toBe(true)
  })

  it('prints the quantity of a row whose article is a vara', () => {
    expect(printsAmountOnly({ amount_only: true, quantity: 1 }, 'invoice', 'vara')).toBe(false)
  })
})

describe('canMarkAmountOnly: the editor offers the mark only where it changes no amount', () => {
  it('offers it on a service row of one unit without a discount', () => {
    expect(canMarkAmountOnly({ line_type: 'product', quantity: 1 })).toBe(true)
    expect(canMarkAmountOnly({ quantity: 1, discount_percent: null }, 'tjanst')).toBe(true)
  })

  it('never offers it where turning it on would have to change the quantity or the discount', () => {
    expect(canMarkAmountOnly({ quantity: 5 })).toBe(false)
    expect(canMarkAmountOnly({ quantity: 1, discount_percent: 10 })).toBe(false)
  })

  it('never offers it on goods, a kundorder row or a text row', () => {
    expect(canMarkAmountOnly({ quantity: 1 }, 'vara')).toBe(false)
    expect(canMarkAmountOnly({ quantity: 1, sales_order_item_id: 'order-line-1' })).toBe(false)
    expect(canMarkAmountOnly({ line_type: 'text', quantity: 0 })).toBe(false)
  })
})
