import { describe, expect, it } from 'vitest'
import type { InvoiceExtractionResult } from '@/types'
import { isOwnCreditProposal, mayStandOnItsOwn, readingAsCredit } from '../credit-reading'
import { rowsFromReading } from '../reading-rows'

const reading = (over: Partial<InvoiceExtractionResult> = {}): InvoiceExtractionResult =>
  ({
    supplier: { name: 'Leverantör AB' },
    invoice: { invoiceNumber: 'K-1', invoiceDate: '2026-05-10', currency: 'SEK' },
    lineItems: [
      { description: 'Retur', quantity: 1, unitPrice: 900, lineTotal: 900, vatRate: 25, accountSuggestion: null },
      { description: 'Hanteringsavgift', quantity: 1, unitPrice: -100, lineTotal: -100, vatRate: 25, accountSuggestion: null },
    ],
    totals: { subtotal: 800, vatAmount: 200, total: 1000 },
    vatBreakdown: [{ rate: 25, base: 800, amount: 200 }],
    confidence: 1,
    ...over,
  }) as unknown as InvoiceExtractionResult

const editor = { vatRegistered: true, reverseCharge: false }

describe('which credit notes may be registered on their own', () => {
  it.each([
    ['partial', 'invoice_number', true],
    ['none', null, true],
    ['ambiguous', null, true],
    ['amount_differs', 'invoice_number', true],
    // Kreditera takes the whole invoice it references.
    ['matched', 'invoice_number', false],
    // The same amount is a guess.
    ['matched', 'supplier_amount', true],
    // Registered as well, it would be credited twice.
    ['already_credited', 'invoice_number', false],
  ] as const)('%s on %s: %s', (status, matched_on, own) => {
    expect(mayStandOnItsOwn({ status, matched_on })).toBe(own)
  })

  it('a staged one says so itself, and nothing else does', () => {
    expect(isOwnCreditProposal({ own_credit: true })).toBe(true)
    for (const params of [{ own_credit: 'true' }, { total: -1250 }, {}, null, undefined]) expect(isOwnCreditProposal(params)).toBe(false)
  })
})

describe('readingAsCredit', () => {
  it('turns a credit note printed above zero below zero, and the lines keep their signs against each other', () => {
    const credit = readingAsCredit(reading())
    expect(credit.lineItems.map((l) => l.lineTotal)).toEqual([-900, 100])
    expect(credit.totals).toMatchObject({ subtotal: -800, vatAmount: -200, total: -1000 })
    expect(credit.vatBreakdown).toEqual([{ rate: 25, base: -800, amount: -200 }])
  })

  it('leaves a credit note already below zero as it is', () => {
    const below = readingAsCredit(reading())
    expect(readingAsCredit(below)).toEqual(below)
  })

  it('settles a reading with the lines below zero and the total above on the credit side', () => {
    const credit = readingAsCredit(
      reading({
        lineItems: [{ description: 'Retur', quantity: 1, unitPrice: -800, lineTotal: -800, vatRate: 25, accountSuggestion: null }],
      }),
    )
    expect(credit.lineItems[0]!.lineTotal).toBe(-800)
    expect(credit.totals.total).toBe(-1000)
  })

  it('gives the form rows that add up to the credit below zero', () => {
    expect(rowsFromReading(readingAsCredit(reading()), editor)).toMatchObject({
      invoiceTotal: -1000,
      invoiceVat: -200,
      rows: [{ amount: -800, vat_rate: 0.25 }],
    })
  })

  it('turns the moms per rate together, so a rate that goes the other way still does', () => {
    const credit = readingAsCredit(
      reading({ vatBreakdown: [{ rate: 25, base: 900, amount: 225 }, { rate: 12, base: -100, amount: -12 }] } as never),
    )
    expect(credit.vatBreakdown).toEqual([{ rate: 25, base: -900, amount: -225 }, { rate: 12, base: 100, amount: 12 }])
  })

  it('leaves what was not read alone', () => {
    const credit = readingAsCredit(reading({ lineItems: [], totals: { subtotal: null, vatAmount: null, total: 500 }, vatBreakdown: [] }))
    expect(credit.totals).toEqual({ subtotal: null, vatAmount: null, total: -500, roundingAmount: undefined })
  })
})
