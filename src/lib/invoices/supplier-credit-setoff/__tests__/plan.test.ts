import { describe, expect, it } from 'vitest'
import {
  creditSetoffIneligibility,
  creditWaitsForRefund,
  isStandaloneSupplierCredit,
  planCreditSetoff,
  referencedFirst,
  suggestCreditSetoff,
  suggestReferencedSetoff,
  type CreditSetoffFacts,
} from '../plan'

const invoice = (over: Partial<CreditSetoffFacts> = {}): CreditSetoffFacts => ({
  id: 'inv-1',
  supplierId: 'sup-1',
  number: '4711',
  arrivalNumber: 7,
  status: 'registered',
  isCreditNote: false,
  currency: 'SEK',
  total: 1250,
  remaining: 1250,
  invoiceDate: '2026-05-01',
  settleableFrom: '2026-05-01',
  dueDate: '2026-05-31',
  booked: true,
  paymentInFlight: false,
  ...over,
})

const credit = (over: Partial<CreditSetoffFacts> = {}): CreditSetoffFacts =>
  invoice({ id: 'cre-1', number: 'K-1', total: -500, remaining: -500, settleableFrom: '2026-05-10', ...over })

const plan = (over: Partial<Parameters<typeof planCreditSetoff>[0]> = {}) =>
  planCreditSetoff({
    credit: credit(),
    invoices: [invoice()],
    allocations: [{ supplierInvoiceId: 'inv-1', amount: 500 }],
    setoffDate: '2026-06-01',
    today: '2026-06-01',
    ...over,
  })

describe('isStandaloneSupplierCredit', () => {
  it('is an invoice below zero that Kreditera did not make', () => {
    expect(isStandaloneSupplierCredit({ total: -1, is_credit_note: false })).toBe(true)
    expect(isStandaloneSupplierCredit({ total: -1, is_credit_note: true })).toBe(false)
    expect(isStandaloneSupplierCredit({ total: 1, is_credit_note: false })).toBe(false)
  })
})

describe('creditSetoffIneligibility', () => {
  it('takes an open credit and an open invoice, part paid ones included', () => {
    expect(creditSetoffIneligibility(credit())).toBeNull()
    expect(creditSetoffIneligibility(credit({ status: 'partially_paid', remaining: -100 }))).toBeNull()
    expect(creditSetoffIneligibility(invoice({ status: 'overdue' }))).toBeNull()
  })
  it.each([
    [credit({ remaining: 0, status: 'paid' }), 'not_open'],
    [invoice({ status: 'credited' }), 'not_open'],
    [invoice({ currency: 'EUR' }), 'currency'],
    [invoice({ booked: false }), 'not_booked'],
    [invoice({ paymentInFlight: true }), 'payment_in_flight'],
  ])('names why it cannot', (facts, reason) => {
    expect(creditSetoffIneligibility(facts)).toBe(reason)
  })
})

describe('suggestCreditSetoff', () => {
  it('spreads the credit over the invoices in order, each up to what it has left', () => {
    expect(
      suggestCreditSetoff(500, [
        { id: 'a', remaining: 300.1 },
        { id: 'b', remaining: 50 },
        { id: 'c', remaining: 900 },
        { id: 'd', remaining: 900 },
      ]),
    ).toEqual([
      { supplierInvoiceId: 'a', amount: 300.1 },
      { supplierInvoiceId: 'b', amount: 50 },
      { supplierInvoiceId: 'c', amount: 149.9 },
    ])
  })
  it('leaves what no invoice takes on the credit', () => {
    expect(suggestCreditSetoff(500, [{ id: 'a', remaining: 120 }])).toEqual([{ supplierInvoiceId: 'a', amount: 120 }])
    expect(suggestCreditSetoff(500, [])).toEqual([])
  })
})

describe('planCreditSetoff', () => {
  it('plans the whole credit, and part of it over several invoices', () => {
    expect(plan()).toMatchObject({ ok: true, plan: { total: 500, setoffDate: '2026-06-01' } })
    expect(
      plan({
        invoices: [invoice(), invoice({ id: 'inv-2', total: 80, remaining: 80 })],
        allocations: [
          { supplierInvoiceId: 'inv-1', amount: 100.1 },
          { supplierInvoiceId: 'inv-2', amount: 50.2 },
        ],
      }),
    ).toMatchObject({ ok: true, plan: { total: 150.3, settled: [{ amount: 100.1 }, { amount: 50.2 }] } })
  })

  it.each([
    ['a credit that is an ordinary invoice', { credit: invoice({ id: 'cre-1' }) }, 'SI_SETOFF_NOT_A_CREDIT'],
    ["Kreditera's own credit note", { credit: credit({ isCreditNote: true }) }, 'SI_SETOFF_NOT_A_CREDIT'],
    ['a credit used up', { credit: credit({ status: 'paid', remaining: 0 }) }, 'SETOFF_SUPPLIER_INVOICE_NOT_OPEN'],
    ['an invoice the company does not have', { invoices: [] }, 'SETOFF_SUPPLIER_INVOICE_NOT_FOUND'],
    ["another supplier's invoice", { invoices: [invoice({ supplierId: 'sup-2' })] }, 'SI_SETOFF_OTHER_SUPPLIER'],
    ['another credit', { invoices: [invoice({ total: -90, remaining: -90 })] }, 'SETOFF_SUPPLIER_INVOICE_NOT_OPEN'],
    ['a paid invoice', { invoices: [invoice({ status: 'paid', remaining: 0 })] }, 'SETOFF_SUPPLIER_INVOICE_NOT_OPEN'],
    ['another currency', { invoices: [invoice({ currency: 'EUR' })] }, 'SETOFF_CURRENCY_UNSUPPORTED'],
    ['an invoice not booked', { invoices: [invoice({ booked: false })] }, 'SETOFF_INVOICE_NOT_BOOKED'],
    ['an invoice being paid', { invoices: [invoice({ paymentInFlight: true })] }, 'SETOFF_PAYMENT_IN_FLIGHT'],
    ['no invoice', { allocations: [] }, 'SETOFF_INVALID_AMOUNT'],
    ['a zero amount', { allocations: [{ supplierInvoiceId: 'inv-1', amount: 0 }] }, 'SETOFF_INVALID_AMOUNT'],
    ['a negative amount', { allocations: [{ supplierInvoiceId: 'inv-1', amount: -1 }] }, 'SETOFF_INVALID_AMOUNT'],
    ['a part of an öre', { allocations: [{ supplierInvoiceId: 'inv-1', amount: 10.005 }] }, 'SETOFF_INVALID_AMOUNT'],
    ['more than the credit', { allocations: [{ supplierInvoiceId: 'inv-1', amount: 500.01 }] }, 'SETOFF_AMOUNT_EXCEEDS_REMAINING'],
    [
      'more than the invoice',
      { invoices: [invoice({ remaining: 400 })], allocations: [{ supplierInvoiceId: 'inv-1', amount: 400.01 }] },
      'SETOFF_AMOUNT_EXCEEDS_REMAINING',
    ],
    [
      'the same invoice twice',
      {
        allocations: [
          { supplierInvoiceId: 'inv-1', amount: 1 },
          { supplierInvoiceId: 'inv-1', amount: 1 },
        ],
      },
      'SI_SETOFF_DUPLICATE_INVOICE',
    ],
    ['a day ahead', { setoffDate: '2026-06-02' }, 'SETOFF_DATE_INVALID'],
    ['a day before the credit', { setoffDate: '2026-05-09' }, 'SETOFF_DATE_INVALID'],
    ['a day before an invoice can be settled', { invoices: [invoice({ settleableFrom: '2026-06-01' })], setoffDate: '2026-05-31' }, 'SETOFF_DATE_INVALID'],
  ] as const)('refuses %s', (_name, over, code) => {
    expect(plan(over as never)).toMatchObject({ ok: false, code })
  })

  it('adds several invoices up against the credit', () => {
    expect(
      plan({
        invoices: [invoice(), invoice({ id: 'inv-2' })],
        allocations: [
          { supplierInvoiceId: 'inv-1', amount: 300 },
          { supplierInvoiceId: 'inv-2', amount: 200.01 },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'SETOFF_AMOUNT_EXCEEDS_REMAINING', details: { supplier_invoice_id: 'cre-1' } })
  })
})

describe('referencedFirst', () => {
  const offered = [
    { id: 'inv-1', remaining: 300 },
    { id: 'inv-2', remaining: 1000 },
  ]

  it('puts the invoice the credit note refers to first, so the suggestion settles it first', () => {
    const ordered = referencedFirst(offered, 'inv-2')
    expect(ordered.map((i) => i.id)).toEqual(['inv-2', 'inv-1'])
    expect(suggestCreditSetoff(500, ordered)).toEqual([{ supplierInvoiceId: 'inv-2', amount: 500 }])
  })

  it('keeps the order given when it names none, or one not offered', () => {
    expect(referencedFirst(offered, null).map((i) => i.id)).toEqual(['inv-1', 'inv-2'])
    expect(referencedFirst(offered, 'inv-9').map((i) => i.id)).toEqual(['inv-1', 'inv-2'])
  })
})

describe('suggestReferencedSetoff', () => {
  const eligible = [
    { id: 'inv-1', remaining: 300 },
    { id: 'inv-2', remaining: 1000 },
  ]

  it('fills the named invoice first', () => {
    expect(suggestReferencedSetoff(500, eligible, 'inv-2')).toEqual([{ supplierInvoiceId: 'inv-2', amount: 500 }])
  })

  it('spreads oldest first when the credit note names none', () => {
    expect(suggestReferencedSetoff(500, eligible, null)).toEqual([
      { supplierInvoiceId: 'inv-1', amount: 300 },
      { supplierInvoiceId: 'inv-2', amount: 200 },
    ])
  })

  it('suggests nothing when the named invoice cannot take it now, rather than another invoice', () => {
    expect(suggestReferencedSetoff(500, eligible, 'inv-blocked')).toEqual([])
  })
})

describe('creditWaitsForRefund', () => {
  const credit = (over: Record<string, unknown> = {}) => ({
    total: -2234, is_credit_note: false, registration_journal_entry_id: null, status: 'registered', remaining_amount: -2234, ...over,
  })

  it('keeps a kontantmetod credit waiting until the whole refund is linked', () => {
    expect(creditWaitsForRefund(credit(), 'cash')).toBe(true)
    // After a 1 000 refund the credit is partially_paid with 1 234 still to come back.
    expect(creditWaitsForRefund(credit({ status: 'partially_paid', remaining_amount: -1234 }), 'cash')).toBe(true)
    expect(creditWaitsForRefund(credit({ status: 'paid', remaining_amount: 0 }), 'cash')).toBe(false)
  })

  it('never waits under faktureringsmetoden, once booked, or for Kreditera\'s own credit note', () => {
    expect(creditWaitsForRefund(credit(), 'accrual')).toBe(false)
    expect(creditWaitsForRefund(credit(), undefined)).toBe(false)
    expect(creditWaitsForRefund(credit({ registration_journal_entry_id: 'je-1' }), 'cash')).toBe(false)
    expect(creditWaitsForRefund(credit({ is_credit_note: true }), 'cash')).toBe(false)
  })
})
