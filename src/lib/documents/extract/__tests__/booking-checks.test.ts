import { describe, expect, it } from 'vitest'
import type { UnderlagFigures } from '../booking-figures'
import { bookingChecks, type DraftVoucher } from '../booking-checks'

const figures = (over: Partial<UnderlagFigures> = {}): UnderlagFigures => ({
  total: 1250,
  vat: 250,
  date: '2026-11-02',
  currency: 'SEK',
  ...over,
})

// A receipt paid from the bank: cost, input VAT, the bank line. Amounts as the form holds them.
const purchase: DraftVoucher = {
  date: '2026-11-02',
  lines: [
    { account_number: '5410', debit_amount: '1000', credit_amount: '' },
    { account_number: '2640', debit_amount: '250', credit_amount: '' },
    { account_number: '1930', debit_amount: '', credit_amount: '1250' },
  ],
}

describe('bookingChecks', () => {
  it('passes a booking that matches the document', () => {
    expect(bookingChecks(purchase, figures())).toEqual([
      { id: 'total', ok: true, underlag: 1250 },
      { id: 'vat', ok: true, underlag: 250 },
      { id: 'date', ok: true, underlag: '2026-11-02' },
    ])
  })

  it('names the document figure when the booking differs', () => {
    const checks = bookingChecks(purchase, figures({ total: 1300, vat: 260, date: '2026-11-01' }))
    expect(checks).toEqual([
      { id: 'total', ok: false, underlag: 1300 },
      { id: 'vat', ok: false, underlag: 260 },
      { id: 'date', ok: false, underlag: '2026-11-01' },
    ])
  })

  it('compares to the öre', () => {
    expect(bookingChecks(purchase, figures({ total: 1250.004 }))[0].ok).toBe(true)
    expect(bookingChecks(purchase, figures({ total: 1250.01 }))[0].ok).toBe(false)
  })

  it('warns about VAT on the document that the booking leaves out', () => {
    const noVat: DraftVoucher = {
      date: '2026-11-02',
      lines: [
        { account_number: '5410', debit_amount: '1250', credit_amount: '' },
        { account_number: '1930', debit_amount: '', credit_amount: '1250' },
      ],
    }
    expect(bookingChecks(noVat, figures()).find((c) => c.id === 'vat')).toEqual({ id: 'vat', ok: false, underlag: 250 })
  })

  it('reads output VAT on a sale and a credit note with negative amounts', () => {
    const sale: DraftVoucher = {
      date: '2026-11-02',
      lines: [
        { account_number: '1510', debit_amount: 1250, credit_amount: 0 },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
        { account_number: '2611', debit_amount: 0, credit_amount: 250 },
      ],
    }
    expect(bookingChecks(sale, figures({ total: -1250, vat: -250 })).map((c) => c.ok)).toEqual([true, true, true])
  })

  it('nets a reverse charge pair to no VAT', () => {
    const reverse: DraftVoucher = {
      date: '2026-11-02',
      lines: [
        { account_number: '4535', debit_amount: '1000', credit_amount: '' },
        { account_number: '2645', debit_amount: '250', credit_amount: '' },
        { account_number: '2614', debit_amount: '', credit_amount: '250' },
        { account_number: '1930', debit_amount: '', credit_amount: '1000' },
      ],
    }
    expect(bookingChecks(reverse, figures({ total: 1250, vat: 0 })).find((c) => c.id === 'vat')?.ok).toBe(true)
  })

  it('leaves out the amount checks for a document in another currency', () => {
    expect(bookingChecks(purchase, figures({ currency: 'EUR' })).map((c) => c.id)).toEqual(['date'])
  })

  it('reads a document without a currency as kronor', () => {
    expect(bookingChecks(purchase, figures({ currency: null })).map((c) => c.id)).toEqual(['total', 'vat', 'date'])
  })

  it('leaves out the amount checks before any amount is entered', () => {
    const empty: DraftVoucher = { date: '2026-11-02', lines: [{ account_number: '', debit_amount: '', credit_amount: '' }] }
    expect(bookingChecks(empty, figures()).map((c) => c.id)).toEqual(['date'])
  })

  it('leaves out a check the document has no figure for', () => {
    expect(bookingChecks(purchase, figures({ vat: null, date: null })).map((c) => c.id)).toEqual(['total'])
  })

  it('leaves out the date check while the form has no date', () => {
    expect(bookingChecks({ ...purchase, date: '' }, figures()).map((c) => c.id)).toEqual(['total', 'vat'])
  })

  it('has nothing to say without a record', () => {
    expect(bookingChecks(purchase, { total: null, vat: null, date: null, currency: null })).toEqual([])
  })
})
