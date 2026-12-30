import { describe, expect, it } from 'vitest'
import { findPurchaseOnEntry, purchaseToFind, searchableNumber, type EntryToCompare, type PurchaseToFind } from '../purchase-on-entry'

interface ReadingOver {
  kind?: string
  supplier?: string | null
  number?: string | null
  date?: string | null
  currency?: string
  total?: number
}
const reading = (over: ReadingOver = {}) => ({
  documentKind: over.kind ?? 'receipt',
  supplier: { name: over.supplier === undefined ? 'Nordljus (Exempel Teknik AB)' : over.supplier },
  invoice: {
    invoiceNumber: over.number === undefined ? 'QWE12RTY-0815' : over.number,
    invoiceDate: over.date === undefined ? '2026-11-25' : over.date,
    currency: over.currency ?? 'SEK',
  },
  totals: { total: over.total ?? 486.25, subtotal: 389, vatAmount: 97.25 },
})
const find = (over: ReadingOver = {}) => purchaseToFind({ kind_hint: null, extracted_data: reading(over) }) as PurchaseToFind

type Line = EntryToCompare['lines'][number]
const debit = (account_number: string, amount: number, line_description: string | null = null): Line => ({ account_number, debit_amount: amount, credit_amount: 0, line_description })
const credit = (account_number: string, amount: number, line_description: string | null = null): Line => ({ account_number, debit_amount: 0, credit_amount: amount, line_description })

/** One card purchase as a connected card service books it: the trade name, the total on the card's account. */
const entry = (over: Partial<EntryToCompare> = {}): EntryToCompare => ({
  id: 'je-1',
  voucher_series: 'A',
  voucher_number: 205,
  entry_date: '2026-11-27',
  description: 'NORDLJUS (Kort AMQ5M)',
  status: 'posted',
  source_type: 'manual',
  lines: [debit('6540', 389), debit('2641', 97.25), credit('1931', 486.25)],
  underlag: [],
  ...over,
})

/** A month of card purchases booked by hand on one verifikat: the receipt's total stands on no line. */
const cardMonth = (over: Partial<EntryToCompare> = {}) =>
  entry({
    id: 'je-month',
    voucher_number: 212,
    entry_date: '2026-11-25',
    description: 'Kortköp november 2026',
    lines: [
      debit('6540', 1840.5, 'Molntjänst 1 120,30 (3/11), Databas 720,20 (4/11)'),
      debit('6540', 389, 'Nordljus, Exempel Teknik AB, kvitto QWE12RTY-0815 (25/11)'),
      debit('2641', 97.25, 'Ingående moms Nordljus'),
      credit('1931', 2326.75, 'Företagskort'),
    ],
    ...over,
  })

describe('purchaseToFind', () => {
  it('reads what a receipt or an invoice can be found by', () => {
    expect(find()).toEqual({ total: 486.25, net: 389, kronor: true, number: 'QWE12RTY-0815', seller: 'Nordljus (Exempel Teknik AB)', date: '2026-11-25' })
    expect(find({ kind: 'supplier_invoice' })).not.toBeNull()
  })

  it('is null for what is no purchase, or gives nothing to find it by', () => {
    expect(find({ kind: 'other' })).toBeNull()
    expect(find({ kind: 'credit_note' })).toBeNull()
    expect(find({ date: null })).toBeNull()
    expect(find({ total: 0 })).toBeNull()
    expect(find({ total: -486.25 })).toBeNull()
    expect(find({ supplier: null, number: null })).toBeNull()
    expect(purchaseToFind({ kind_hint: null, extracted_data: null })).toBeNull()
  })

  it('does not search for a number too short to name a document', () => {
    expect(searchableNumber(find({ number: '12' }))).toBeNull()
    expect(searchableNumber(find({ number: '1042' }))).toBe('1042')
  })

  it('does not search for a number that reads as a date, which verifikat texts are full of', () => {
    for (const number of ['2026', '2026-11', '202611', '2026-11-25', '20261125']) expect(searchableNumber(find({ number }))).toBeNull()
    for (const number of ['2026-0042', '2026-1042', '20264215', 'F2026-11']) expect(searchableNumber(find({ number }))).toBe(number)
  })
})

describe('findPurchaseOnEntry: by the number', () => {
  it('finds a receipt named on one line of a month of card purchases', () => {
    const rent = entry({ id: 'je-rent', description: 'Hyra', lines: [debit('5010', 9000), credit('1930', 9000)] })
    expect(findPurchaseOnEntry(find(), [cardMonth(), rent])).toMatchObject({ basis: 'number', has_underlag: false, entry: { id: 'je-month' } })
  })

  it('never takes another receipt on the shared verifikat for the underlag of this purchase', () => {
    const found = findPurchaseOnEntry(find(), [cardMonth({ underlag: [{ number: 'OTHER-1', date: '2026-11-01' }] })])
    expect(found).toMatchObject({ basis: 'number', has_underlag: false })
  })

  it('takes the number with the amount, or with the seller when a foreign purchase is booked in kronor', () => {
    const byAmount = entry({ description: 'Faktura 20415', lines: [debit('6540', 389), debit('2641', 97.25), credit('2440', 486.25)] })
    expect(findPurchaseOnEntry(find({ number: '20415' }), [byAmount])?.basis).toBe('number')
    const foreign = entry({ description: 'Nordljus 20415', lines: [debit('6540', 2940.6), credit('1930', 2940.6)] })
    expect(findPurchaseOnEntry(find({ number: '20415', currency: 'EUR' }), [foreign])?.basis).toBe('number')
  })

  it("is not fooled by another seller's document of the same number, or by a longer number", () => {
    const other = entry({ description: 'Faktura 20415 Kontorsvaror', lines: [debit('6110', 800), debit('2641', 200), credit('2440', 1000)] })
    expect(findPurchaseOnEntry(find({ number: '20415' }), [other])).toBeNull()
    const longer = entry({ description: 'Faktura 120415', entry_date: '2026-10-01' })
    expect(findPurchaseOnEntry(find({ number: '20415' }), [longer])).toBeNull()
  })

  it('says whether the amount agrees, and names the line that holds the number', () => {
    expect(findPurchaseOnEntry(find(), [cardMonth()])).toMatchObject({ amount_agrees: true, text: 'Nordljus, Exempel Teknik AB, kvitto QWE12RTY-0815 (25/11)' })
    const together = cardMonth({ lines: [debit('6540', 1840.5, 'Molntjänst, Nordljus QWE12RTY-0815, Databas'), credit('1931', 1840.5)] })
    expect(findPurchaseOnEntry(find(), [together])).toMatchObject({ basis: 'number', amount_agrees: false })
  })

  it('is not fooled by a reminder fee that names the invoice and its seller', () => {
    const reminder = entry({ description: 'Påminnelseavgift Nordljus faktura 20415', lines: [debit('6991', 60), credit('1930', 60)] })
    expect(findPurchaseOnEntry(find({ number: '20415' }), [reminder])).toBeNull()
  })

  it("is not fooled by a customer number on last month's bill, whose own underlag says its date", () => {
    const lastMonth = entry({ description: 'Nordljus kund 20415', entry_date: '2026-10-25', underlag: [{ number: '20415', date: '2026-10-25' }] })
    expect(findPurchaseOnEntry(find({ number: '20415' }), [lastMonth])).toBeNull()
  })

  it('cuts a long text', () => {
    const long = entry({ description: `Nordljus QWE12RTY-0815 ${'mycket text '.repeat(20)}` })
    expect(findPurchaseOnEntry(find(), [long])?.text).toMatch(/^Nordljus QWE12RTY-0815 .{1,80}…$/)
  })

  it('shows the number, or the seller, when it stands far into a long text', () => {
    const month = 'Molntjänst 1 120,30 (3/11), Databas 720,20 (4/11), Kontorsvaror 312,00 (7/11), Hotell 1 840,00 (12/11), '
    const numbered = entry({ description: `${month}Nordljus QWE12RTY-0815, Parkering 45,00 (26/11), ${'mer text '.repeat(12)}` })
    const text = findPurchaseOnEntry(find(), [numbered])?.text ?? ''
    expect(text).toMatch(/^….*Nordljus QWE12RTY-0815, .*…$/)
    expect(text.length).toBeLessThanOrEqual(92)
    const grouped = entry({ description: `${month}Nordljus 2041 5555` })
    expect(findPurchaseOnEntry(find({ number: '20415555' }), [grouped])?.text).toMatch(/^….*Nordljus 2041 5555$/)
    const named = entry({ description: `${month}NORDLJUS`, lines: [debit('6540', 486.25), credit('1931', 486.25)] })
    expect(findPurchaseOnEntry(find({ supplier: 'Nordljus' }), [named])).toMatchObject({ basis: 'seller_amount', text: expect.stringMatching(/^….*NORDLJUS$/) })
  })

  it('leaves a document two verifikat name to the person, and does not fall back on the amount', () => {
    expect(findPurchaseOnEntry(find(), [cardMonth(), cardMonth({ id: 'je-twice', voucher_number: 213 }), entry()])).toBeNull()
  })
})

describe('findPurchaseOnEntry: by the seller and the amount', () => {
  it('finds what a card service booked under the trade name, two days later', () => {
    expect(findPurchaseOnEntry(find(), [entry()])).toMatchObject({ basis: 'seller_amount', has_underlag: false, entry: { id: 'je-1' } })
  })

  it('says the verifikat has its underlag when it books this purchase alone, read or not', () => {
    expect(findPurchaseOnEntry(find(), [entry({ underlag: [{ number: null, date: null }] })])?.has_underlag).toBe(true)
    expect(findPurchaseOnEntry(find(), [entry({ underlag: [{ number: 'qwe12rty-0815', date: '2026-11-25' }] })])?.has_underlag).toBe(true)
  })

  it("never calls last month's subscription receipt this month's booking", () => {
    expect(findPurchaseOnEntry(find(), [entry({ entry_date: '2026-12-27' })])).toBeNull()
    expect(findPurchaseOnEntry(find(), [entry({ entry_date: '2026-12-02' })])?.basis).toBe('seller_amount')
    expect(findPurchaseOnEntry(find(), [entry({ entry_date: '2026-12-03' })])).toBeNull()
  })

  it('leaves the same price a day later alone when that verifikat holds its own receipt', () => {
    expect(findPurchaseOnEntry(find(), [entry({ underlag: [{ number: 'QWE12RTY-0816', date: '2026-11-26' }] })])).toBeNull()
    expect(findPurchaseOnEntry(find({ number: null }), [entry({ underlag: [{ number: null, date: '2026-11-26' }] })])).toBeNull()
  })

  it('needs the seller, the total and one verifikat', () => {
    expect(findPurchaseOnEntry(find(), [entry({ description: 'KONTORSBOLAGET' })])).toBeNull()
    expect(findPurchaseOnEntry(find({ supplier: null }), [entry()])).toBeNull()
    expect(findPurchaseOnEntry(find({ total: 312 }), [entry()])).toBeNull()
    expect(findPurchaseOnEntry(find(), [entry(), entry({ id: 'je-2', voucher_number: 206 })])).toBeNull()
  })

  it("takes the seller's first word for its name, never a later one that any seller could have", () => {
    const garage = { supplier: 'Stockholm Parkering AB', number: null }
    expect(findPurchaseOnEntry(find(garage), [entry({ description: 'Parkering' })])).toBeNull()
    expect(findPurchaseOnEntry(find(garage), [entry({ description: 'STOCKHOLM PARKERING 26/11' })])?.basis).toBe('seller_amount')
    expect(findPurchaseOnEntry(find({ supplier: 'Adobe Systems Software Ireland', number: null }), [entry({ description: 'ADOBE' })])?.basis).toBe('seller_amount')
  })

  it('compares kronor only: the same figure in euro is another amount', () => {
    expect(findPurchaseOnEntry(find({ currency: 'EUR' }), [entry()])).toBeNull()
  })
})

describe('findPurchaseOnEntry: only a verifikat that books a purchase', () => {
  const others: Array<[string, Partial<EntryToCompare>]> = [
    ['a sale', { lines: [debit('1930', 486.25), credit('3001', 389), credit('2611', 97.25)] }],
    ['the payment of a debt', { lines: [debit('2440', 486.25), credit('1930', 486.25)] }],
    ['a refund', { lines: [debit('1931', 486.25), credit('6540', 389), credit('2641', 97.25)] }],
    ['a storno', { source_type: 'storno' }],
    ['a draft', { status: 'draft' }],
    ['a reversed verifikat', { status: 'reversed' }],
  ]
  it.each(others)('passes over %s', (_what, over) => {
    expect(findPurchaseOnEntry(find(), [entry({ description: 'Nordljus QWE12RTY-0815', ...over })])).toBeNull()
  })
})
