import { describe, it, expect } from 'vitest'
import { findSupplierInvoiceMatch, supplierInvoiceMatchLevel, supplierInvoiceMatchReading } from '../supplier-invoice-matching'
import { makeTransaction, makeSupplierInvoice, makeSupplier } from '@/tests/helpers'
import type { SupplierInvoice } from '@/types'

describe('findSupplierInvoiceMatch', () => {
  const supplier = makeSupplier({
    name: 'Kontorsbolaget AB',
    bankgiro: '123-4567',
    plusgiro: '987654-3',
  })

  it('returns null for empty invoice list', () => {
    const tx = makeTransaction({ amount: -1000 })
    expect(findSupplierInvoiceMatch(tx, [])).toBeNull()
  })

  it('returns null for zero-amount transactions', () => {
    const tx = makeTransaction({ amount: 0 })
    const inv = makeSupplierInvoice({ status: 'registered', remaining_amount: 1000 })
    expect(findSupplierInvoiceMatch(tx, [inv])).toBeNull()
  })

  it('skips paid invoices (remaining_amount = 0)', () => {
    const tx = makeTransaction({ amount: -1000, reference: '12345' })
    const inv = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 0,
      payment_reference: '12345',
    })
    expect(findSupplierInvoiceMatch(tx, [inv])).toBeNull()
  })

  it('skips invoices with non-matching status', () => {
    const tx = makeTransaction({ amount: -1000, reference: '12345' })
    const inv = makeSupplierInvoice({
      status: 'paid',
      remaining_amount: 1000,
      payment_reference: '12345',
    })
    expect(findSupplierInvoiceMatch(tx, [inv])).toBeNull()
  })

  // The statuses match-supplier-invoice takes a payment in: an overdue or
  // part-paid invoice is still a debt the payment can settle.
  it.each(['overdue', 'partially_paid'] as const)('suggests a %s invoice like a registered one', (status) => {
    const tx = makeTransaction({ amount: -1000, reference: '12345' })
    const inv = makeSupplierInvoice({ status, remaining_amount: 1000, payment_reference: '12345' })

    const result = findSupplierInvoiceMatch(tx, [inv])

    expect(result?.matchMethod).toBe('payment_reference')
  })

  // Pass 1: Payment reference
  it('matches by payment reference with confidence 0.98', () => {
    const tx = makeTransaction({ amount: -5000, reference: '73100 12345 67890' })
    const inv = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 5000,
      payment_reference: '731001234567890',
    })

    const result = findSupplierInvoiceMatch(tx, [inv])

    expect(result).not.toBeNull()
    expect(result!.confidence).toBe(0.98)
    expect(result!.matchMethod).toBe('payment_reference')
  })

  // Pass 2: Amount + bankgiro
  it('matches by exact amount + bankgiro in description with confidence 0.92', () => {
    const tx = makeTransaction({
      amount: -10000,
      description: 'Betalning BG 1234567 Kontorsbolaget',
    })
    const inv = makeSupplierInvoice({
      status: 'approved',
      remaining_amount: 10000,
      supplier: { ...supplier, bankgiro: '123-4567' },
    })

    const result = findSupplierInvoiceMatch(tx, [inv])

    expect(result).not.toBeNull()
    expect(result!.confidence).toBe(0.92)
    expect(result!.matchMethod).toBe('amount_bankgiro')
  })

  // crm#1204: the shared giro reading (lib/transactions/giro-counterparty).
  // 999-0003 is a valid bankgiro; the digit substring never found it written
  // with its hyphen or only in the bank's counterparty account.
  describe('giro from the shared reading', () => {
    const giroSupplier = makeSupplier({ name: 'Leverantör AB', bankgiro: '999-0003', plusgiro: null })

    it.each([
      ['a formatted bankgiro in the text', { description: 'BG 999-0003', original_description: 'BG 999-0003' }],
      ['the bank counterparty account', { counterparty_account: '999-0003' }],
    ])('matches %s at 0.92', (_label, fields) => {
      const tx = makeTransaction({ amount: -10000, ...fields })
      const inv = makeSupplierInvoice({ status: 'approved', remaining_amount: 10000, supplier: giroSupplier })

      expect(findSupplierInvoiceMatch(tx, [inv])).toMatchObject({ confidence: 0.92, matchMethod: 'amount_bankgiro' })
    })

    it('matches the giro the invoice states when the card has none', () => {
      const tx = makeTransaction({ amount: -10000, counterparty_account: '999-0003' })
      const inv = makeSupplierInvoice({
        status: 'approved',
        remaining_amount: 10000,
        payee_bankgiro: '9990003',
        supplier: { ...giroSupplier, bankgiro: null },
      })

      expect(findSupplierInvoiceMatch(tx, [inv])?.matchMethod).toBe('amount_bankgiro')
    })

    it('never matches on Bankgirot settlement through the company own giro', () => {
      // SEB prints the company's own bankgiro on a leverantörsbetalning; a
      // supplier card that wrongly carries it must not turn that into 0.92.
      const tx = makeTransaction({ amount: -10000, description: 'LBE 999-0003', original_description: 'LBE 999-0003' })
      const inv = makeSupplierInvoice({ status: 'approved', remaining_amount: 10000, supplier: giroSupplier })

      expect(findSupplierInvoiceMatch(tx, [inv])?.matchMethod).not.toBe('amount_bankgiro')
    })

    it('never matches on that settlement printed without the hyphen either', () => {
      // "LBE 9990003" is the same settlement; the number standing whole in the
      // text matched the card's bankgiro directly.
      const tx = makeTransaction({ amount: -10000, description: 'LBE 9990003', original_description: 'LBE 9990003' })
      const inv = makeSupplierInvoice({ status: 'approved', remaining_amount: 10000, supplier: giroSupplier })

      expect(findSupplierInvoiceMatch(tx, [inv])?.matchMethod).not.toBe('amount_bankgiro')
    })
  })

  // Pass 3: Amount + date
  it('matches by exact amount + due date within 5 days with confidence 0.85', () => {
    const tx = makeTransaction({
      amount: -10000,
      date: '2024-07-03', // 2 days after due date
    })
    const inv = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 10000,
      due_date: '2024-07-01',
    })

    const result = findSupplierInvoiceMatch(tx, [inv])

    expect(result).not.toBeNull()
    expect(result!.confidence).toBe(0.85)
    expect(result!.matchMethod).toBe('amount_date')
  })

  it('does not match when date difference exceeds 5 days', () => {
    const tx = makeTransaction({
      amount: -10000,
      date: '2024-07-10', // 9 days after due date
      description: 'random payment',
    })
    const inv = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 10000,
      due_date: '2024-07-01',
    })

    const result = findSupplierInvoiceMatch(tx, [inv])

    expect(result).toBeNull()
  })

  // Pass 4: Fuzzy amount + name
  it('matches by fuzzy amount + supplier name in description with confidence 0.70', () => {
    const tx = makeTransaction({
      amount: -10000,
      description: 'Betalning Kontorsbolaget',
    })
    const inv = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 10000,
      due_date: '2024-01-01', // far away date: won't match pass 3
      supplier: { ...supplier, name: 'Kontorsbolaget AB' },
    })

    const result = findSupplierInvoiceMatch(tx, [inv])

    expect(result).not.toBeNull()
    expect(result!.confidence).toBe(0.70)
    expect(result!.matchMethod).toBe('fuzzy_name')
  })

  it('prefers higher-confidence matches', () => {
    const tx = makeTransaction({
      amount: -5000,
      date: '2024-07-02',
      reference: '999888777',
    })

    const invoiceRef = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 5000,
      payment_reference: '999888777',
      due_date: '2024-07-01',
    })

    const invoiceDate = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 5000,
      due_date: '2024-07-01',
    })

    // Payment reference match should win (0.98 > 0.85)
    const result = findSupplierInvoiceMatch(tx, [invoiceDate, invoiceRef])

    expect(result).not.toBeNull()
    expect(result!.confidence).toBe(0.98)
    expect(result!.matchMethod).toBe('payment_reference')
  })

  it('handles öresavrundning (±0.01 fuzzy)', () => {
    const tx = makeTransaction({
      amount: -999.99,
      description: 'Betalning Kontorsbolaget faktura',
    })
    const inv = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 1000,
      due_date: '2024-01-01',
      supplier: { ...supplier, name: 'Kontorsbolaget AB' },
    })

    const result = findSupplierInvoiceMatch(tx, [inv])

    expect(result).not.toBeNull()
    expect(result!.confidence).toBe(0.70)
  })

  it('ignores short words when matching supplier name', () => {
    const tx = makeTransaction({
      amount: -5000,
      description: 'AB payment', // "AB" is only 2 chars, should be ignored
    })
    const inv = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 5000,
      due_date: '2024-01-01',
      supplier: { ...supplier, name: 'AB' },
    })

    const result = findSupplierInvoiceMatch(tx, [inv])

    // "AB" is filtered out (length < 3), so no name match
    expect(result).toBeNull()
  })

  // Pass 3, widened window: early payments (a reported case)
  it('auto-matches an EARLY exact payment near the invoice date, weeks before due', () => {
    // Paid 2026-06-08, invoice issued 2026-06-05, due 2026-07-05 (27 days out).
    // The old due-date-only ±5d window missed this; the issue→due window catches it.
    const tx = makeTransaction({ amount: -29890, date: '2026-06-08', description: 'Nordljus Advo BG 0000001234567' })
    const inv = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 29890,
      invoice_date: '2026-06-05',
      due_date: '2026-07-05',
    })

    const result = findSupplierInvoiceMatch(tx, [inv])

    expect(result).not.toBeNull()
    expect(result!.confidence).toBe(0.85)
    expect(result!.matchMethod).toBe('amount_date')
  })

  it('still matches a few days AFTER the due date', () => {
    const tx = makeTransaction({ amount: -29890, date: '2026-07-09' }) // due + 4d
    const inv = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 29890,
      invoice_date: '2026-06-05',
      due_date: '2026-07-05',
    })
    expect(findSupplierInvoiceMatch(tx, [inv])!.matchMethod).toBe('amount_date')
  })

  // A payment that fits two open invoices equally well names neither: which
  // one it paid is the person's call, as for a customer payment
  // (offeredInvoiceMatch). The first invoice by id was offered instead, and
  // the bank feed hinted it.
  describe('a tie offers no invoice', () => {
    const cleaner = makeSupplier({ name: 'Fönsterputsarna AB', bankgiro: '555-1239', plusgiro: null })

    it('two suppliers\' invoices of the amount in their windows, nothing naming either', () => {
      const tx = makeTransaction({ amount: -29890, date: '2026-06-08', description: 'bankgiro-betalning' })
      const a = makeSupplierInvoice({
        id: 'inv-a', status: 'registered', remaining_amount: 29890,
        invoice_date: '2026-06-05', due_date: '2026-07-05', supplier,
      })
      const b = makeSupplierInvoice({
        id: 'inv-b', status: 'registered', remaining_amount: 29890,
        invoice_date: '2026-06-04', due_date: '2026-07-04', supplier: cleaner,
      })

      expect(findSupplierInvoiceMatch(tx, [a, b])).toBeNull()
      expect(findSupplierInvoiceMatch(tx, [b, a])).toBeNull()
    })

    it('two suppliers\' invoices of the amount, the text naming one of them', () => {
      // The name reading finds a name word inside any longer word ("Ram AB"
      // in "PROGRAMVARA"), so a name does not decide between equal scores.
      const tx = makeTransaction({ amount: -29890, date: '2026-06-08', description: 'PROGRAMVARA', original_description: 'PROGRAMVARA' })
      const ram = makeSupplier({ name: 'Ram AB', bankgiro: null, plusgiro: null })
      const a = makeSupplierInvoice({
        id: 'inv-a', status: 'registered', remaining_amount: 29890,
        invoice_date: '2026-06-05', due_date: '2026-07-05', supplier,
      })
      const b = makeSupplierInvoice({
        id: 'inv-b', status: 'registered', remaining_amount: 29890,
        invoice_date: '2026-06-04', due_date: '2026-07-04', supplier: ram,
      })

      expect(findSupplierInvoiceMatch(tx, [a, b])).toBeNull()
      expect(findSupplierInvoiceMatch(tx, [b, a])).toBeNull()
    })

    it('one supplier\'s two invoices of the amount, paid to its bankgiro', () => {
      const tx = makeTransaction({ amount: -10000, date: '2026-06-08', description: 'Betalning BG 1234567' })
      const may = makeSupplierInvoice({
        id: 'inv-may', status: 'registered', remaining_amount: 10000,
        invoice_date: '2026-05-05', due_date: '2026-06-04', supplier,
      })
      const june = makeSupplierInvoice({
        id: 'inv-june', status: 'registered', remaining_amount: 10000,
        invoice_date: '2026-06-05', due_date: '2026-07-05', supplier,
      })

      expect(findSupplierInvoiceMatch(tx, [may, june])).toBeNull()
    })

    it('one supplier\'s two invoices within the fuzzy amount, the text naming that supplier', () => {
      const tx = makeTransaction({ amount: -998, date: '2026-09-01', description: 'Betalning Kontorsbolaget' })
      const a = makeSupplierInvoice({ id: 'inv-a', status: 'registered', remaining_amount: 1000, due_date: '2026-01-01', supplier })
      const b = makeSupplierInvoice({ id: 'inv-b', status: 'registered', remaining_amount: 1001, due_date: '2026-01-01', supplier })

      expect(findSupplierInvoiceMatch(tx, [a, b])).toBeNull()
    })

    it('a reference that names two invoices, nothing else telling them apart', () => {
      // OCR numbers are unique per payee, so two suppliers can print the same one.
      const tx = makeTransaction({ amount: -5000, reference: '4455667788', description: 'Bg-betalning' })
      const a = makeSupplierInvoice({ id: 'inv-a', status: 'registered', remaining_amount: 5000, payment_reference: '4455667788', supplier })
      const b = makeSupplierInvoice({ id: 'inv-b', status: 'registered', remaining_amount: 5000, payment_reference: '4455667788', supplier: cleaner })

      expect(findSupplierInvoiceMatch(tx, [a, b])).toBeNull()
    })
  })

  describe('what singles one invoice out', () => {
    const cleaner = makeSupplier({ name: 'Fönsterputsarna AB', bankgiro: '555-1239', plusgiro: null })

    it('the payee giro, between two invoices the reference names', () => {
      const tx = makeTransaction({ amount: -5000, reference: '4455667788', counterparty_account: '555-1239', description: 'Bg-betalning' })
      const a = makeSupplierInvoice({ id: 'inv-a', status: 'registered', remaining_amount: 5000, payment_reference: '4455667788', supplier })
      const b = makeSupplierInvoice({ id: 'inv-b', status: 'registered', remaining_amount: 5000, payment_reference: '4455667788', supplier: cleaner })

      expect(findSupplierInvoiceMatch(tx, [a, b])).toMatchObject({ supplierInvoice: { id: 'inv-b' }, matchMethod: 'payment_reference' })
    })

    it('the strongest reading, whichever invoice is read first', () => {
      // The amount and giro pass answered the first invoice it read, before a
      // later invoice's OCR was looked at.
      const tx = makeTransaction({ amount: -10000, reference: '73100123', description: 'Betalning BG 1234567' })
      const byGiro = makeSupplierInvoice({ id: 'inv-giro', status: 'registered', remaining_amount: 10000, supplier })
      const byOcr = makeSupplierInvoice({ id: 'inv-ocr', status: 'registered', remaining_amount: 10000, payment_reference: '73100123', supplier })

      expect(findSupplierInvoiceMatch(tx, [byGiro, byOcr])).toMatchObject({
        supplierInvoice: { id: 'inv-ocr' },
        confidence: 0.98,
        matchMethod: 'payment_reference',
      })
    })
  })

  it('uses an invoice_date-only window when there is no due_date', () => {
    const tx = makeTransaction({ amount: -29890, date: '2026-06-20' }) // 15 days after issue
    const inv = makeSupplierInvoice({
      status: 'registered',
      remaining_amount: 29890,
      invoice_date: '2026-06-05',
      due_date: null,
    })
    expect(findSupplierInvoiceMatch(tx, [inv])!.matchMethod).toBe('amount_date')
  })

  // Currency: amounts are only ever compared inside one unit. A raw
  // cross-currency compare let a 1000 EUR invoice "exact match" a -1000 SEK
  // debit at 0.85 on every single bank import.
  describe('currency', () => {
    const eurInvoice = (overrides: Partial<SupplierInvoice> = {}) =>
      makeSupplierInvoice({
        status: 'registered',
        currency: 'EUR',
        subtotal: 800,
        vat_amount: 200,
        total: 1000,
        total_sek: null,
        exchange_rate: null,
        remaining_amount: 1000,
        invoice_date: '2026-06-05',
        due_date: '2026-07-05',
        supplier: { ...supplier, name: 'Kontorsbolaget AB' },
        ...overrides,
      })

    it('does NOT match a 1000 EUR invoice to a -1000 SEK debit (no stored rate)', () => {
      const tx = makeTransaction({
        amount: -1000,
        currency: 'SEK',
        date: '2026-06-08',
        description: 'Betalning Kontorsbolaget BG 1234567',
      })

      expect(findSupplierInvoiceMatch(tx, [eurInvoice()])).toBeNull()
    })

    it('does NOT match a 1000 EUR invoice to a -1000 SEK debit even WITH a stored rate', () => {
      // 1000 EUR is 11 500 kr; a 1000 kr debit is a different payment entirely.
      const tx = makeTransaction({
        amount: -1000,
        currency: 'SEK',
        date: '2026-06-08',
        description: 'Betalning Kontorsbolaget BG 1234567',
      })

      expect(
        findSupplierInvoiceMatch(tx, [eurInvoice({ total_sek: 11500, exchange_rate: 11.5 })])
      ).toBeNull()
    })

    it('matches a 1000 EUR invoice to an 11 500 SEK debit using the stored SEK total', () => {
      const tx = makeTransaction({ amount: -11500, currency: 'SEK', date: '2026-06-08' })

      const result = findSupplierInvoiceMatch(tx, [eurInvoice({ total_sek: 11500 })])

      expect(result).not.toBeNull()
      expect(result!.confidence).toBe(0.85)
      expect(result!.matchMethod).toBe('amount_date')
    })

    it('matches a 1000 EUR invoice to an 11 500 SEK debit using the stored exchange_rate', () => {
      // total_sek can be NULL on invoices registered before the SEK columns
      // were populated; the booked rate is still a stored, real rate.
      const tx = makeTransaction({ amount: -11500, currency: 'SEK', date: '2026-06-08' })

      const result = findSupplierInvoiceMatch(tx, [eurInvoice({ exchange_rate: 11.5 })])

      expect(result!.matchMethod).toBe('amount_date')
    })

    it('pro-rates the stored SEK total down to the unpaid remainder', () => {
      // 1000 EUR invoice at 11.5, 400 EUR already paid → 600 EUR left = 6900 kr.
      const tx = makeTransaction({ amount: -6900, currency: 'SEK', date: '2026-06-08' })

      const result = findSupplierInvoiceMatch(tx, [
        eurInvoice({ total_sek: 11500, paid_amount: 400, remaining_amount: 600 }),
      ])

      expect(result!.matchMethod).toBe('amount_date')
      // The full-invoice SEK total must not match the remainder payment.
      const full = makeTransaction({ amount: -11500, currency: 'SEK', date: '2026-06-08' })
      expect(
        findSupplierInvoiceMatch(full, [
          eurInvoice({ total_sek: 11500, paid_amount: 400, remaining_amount: 600 }),
        ])
      ).toBeNull()
    })

    it('never offers a rate-less foreign invoice as a confident match', () => {
      // Description carries the supplier name and the bankgiro, and the date is
      // in-window: every amount-based pass would fire if the raw numbers were
      // compared. Without a rate there is no comparable amount, so none may.
      const tx = makeTransaction({
        amount: -1000,
        currency: 'SEK',
        date: '2026-06-08',
        description: 'Kontorsbolaget BG 1234567 faktura',
      })

      expect(findSupplierInvoiceMatch(tx, [eurInvoice()])).toBeNull()
    })

    it('matches EUR against EUR on raw amounts, no rate needed', () => {
      const tx = makeTransaction({ amount: -1000, currency: 'EUR', date: '2026-06-08' })

      const result = findSupplierInvoiceMatch(tx, [eurInvoice()])

      expect(result!.confidence).toBe(0.85)
      expect(result!.matchMethod).toBe('amount_date')
    })

    it('converts the transaction side too when the bank account is foreign', () => {
      // 11 500 kr SEK invoice paid from a EUR account: 1000 EUR = 11 500 kr.
      const tx = makeTransaction({
        amount: -1000,
        currency: 'EUR',
        amount_sek: -11500,
        exchange_rate: 11.5,
        date: '2026-06-08',
      })
      const inv = makeSupplierInvoice({
        status: 'registered',
        currency: 'SEK',
        total: 11500,
        remaining_amount: 11500,
        invoice_date: '2026-06-05',
        due_date: '2026-07-05',
      })

      expect(findSupplierInvoiceMatch(tx, [inv])!.matchMethod).toBe('amount_date')
    })

    it('still matches a payment reference across currencies (Pass 1 is exempt)', () => {
      // The OCR reference identifies the invoice on its own; no amount involved.
      const tx = makeTransaction({ amount: -11500, currency: 'SEK', reference: '731001234567890' })

      const result = findSupplierInvoiceMatch(tx, [
        eurInvoice({ payment_reference: '731001234567890' }),
      ])

      expect(result!.matchMethod).toBe('payment_reference')
    })

    it('treats a legacy NULL transaction currency as SEK', () => {
      // transactions.currency is nullable (DEFAULT 'SEK'); old rows must not
      // stop matching a plain SEK supplier invoice.
      const tx = makeTransaction({
        amount: -10000,
        currency: null as unknown as 'SEK',
        date: '2024-07-03',
      })
      const inv = makeSupplierInvoice({
        status: 'registered',
        remaining_amount: 10000,
        due_date: '2024-07-01',
      })

      expect(findSupplierInvoiceMatch(tx, [inv])!.matchMethod).toBe('amount_date')
    })

    it('is case-insensitive on currency codes', () => {
      const tx = makeTransaction({
        amount: -1000,
        currency: 'eur' as unknown as 'EUR',
        date: '2026-06-08',
      })

      expect(findSupplierInvoiceMatch(tx, [eurInvoice()])!.matchMethod).toBe('amount_date')
    })
  })
})

/**
 * Monthly invoices of one amount to one giro: only the OCR number tells them
 * apart. 1234567897 and 9876543217 are valid OCR numbers (Luhn) of one length.
 */
describe('the OCR number the row was paid with', () => {
  const OCR = '1234567897'
  const OTHER_OCR = '9876543217'
  const landlord = makeSupplier({ name: 'Exempelhyra AB', bankgiro: '999-0003', plusgiro: null })
  const rent = (overrides: Partial<SupplierInvoice> = {}) =>
    makeSupplierInvoice({
      id: 'inv-may', status: 'registered', total: 10000, remaining_amount: 10000, payment_reference: OCR,
      invoice_date: '2026-05-05', due_date: '2026-06-04', supplier: landlord, ...overrides,
    })
  const debit = { amount: -10000, date: '2026-06-01', description: 'Betalning' }
  const toGiro = { counterparty_account: '999-0003' }

  it.each([
    ['the giro', toGiro],
    ['the credit period', {}],
    ['the name', { date: '2026-09-01', description: 'EXEMPELHYRA' }],
  ])('a row paid to another OCR number is no suggestion, though the amount and %s agree', (_label, fields) => {
    expect(findSupplierInvoiceMatch(makeTransaction({ ...debit, ...fields, reference: OTHER_OCR }), [rent()])).toBeNull()
    expect(supplierInvoiceMatchLevel(makeTransaction({ ...debit, ...fields, reference: OTHER_OCR }), rent())).toBeNull()
  })

  it.each([
    ['no reference', null, OCR],
    ['a message', 'Hyra maj', OCR],
    ['the bank\'s own number, of another length', '123456789012347', OCR],
    ['a number with a wrong check digit, one digit mistyped or misread', '1234567887', OCR],
    ['an invoice number with a hyphen', '2026-0042', OCR],
    ['an OCR number, the invoice having none', OTHER_OCR, null],
    ['an OCR number, the invoice having an invoice number', OTHER_OCR, 'F-1042'],
    ['an OCR number, the invoice\'s being misread', OCR, '1234567887'],
  ])('keeps the suggestion for a row with %s', (_label, reference, payment_reference) => {
    const match = (fields: object) => findSupplierInvoiceMatch(makeTransaction({ ...debit, ...fields, reference }), [rent({ payment_reference })])
    expect(match(toGiro)).toMatchObject({ confidence: 0.92, matchMethod: 'amount_bankgiro' })
    expect(match({})).toMatchObject({ confidence: 0.85, matchMethod: 'amount_date' })
  })

  it('the same OCR number, however it is grouped, is the strongest suggestion', () => {
    for (const reference of [OCR, '12345 67897', '123 456 789 7']) {
      expect(findSupplierInvoiceMatch(makeTransaction({ ...debit, ...toGiro, reference }), [rent()])).toMatchObject({ confidence: 0.98 })
    }
  })

  it('leaves the invoice it may have paid, when another open one asks for another OCR number', () => {
    const tx = makeTransaction({ ...debit, ...toGiro, reference: OTHER_OCR })
    const withoutOcr = rent({ id: 'inv-june', payment_reference: null })
    expect(findSupplierInvoiceMatch(tx, [rent(), withoutOcr])?.supplierInvoice.id).toBe('inv-june')
  })

  it('in the bank text, it decides between two open invoices the row fits as well', () => {
    const june = rent({ id: 'inv-june', payment_reference: OTHER_OCR })
    const match = (description: string) => findSupplierInvoiceMatch(makeTransaction({ ...debit, ...toGiro, description, original_description: description }), [rent(), june])
    expect(match(`Bg-bet 999-0003 ${OTHER_OCR}`)).toMatchObject({ supplierInvoice: { id: 'inv-june' }, confidence: 0.92 })
    expect(match('Bg-bet 999-0003 12345 67897')?.supplierInvoice.id).toBe('inv-may')
    // Neither, or both: the person's call still.
    expect(match('Bg-bet 999-0003 55512345678975')).toBeNull()
    expect(match(`Bg-bet ${OCR} ${OTHER_OCR}`)).toBeNull()
  })
})

describe('supplierInvoiceMatchReading (why one invoice reads as the payment)', () => {
  // 999-0003 is a valid bankgiro (the shared giro reading checks it).
  const supplier = makeSupplier({ name: 'Exempelrör AB', bankgiro: '999-0003', plusgiro: null })

  it('names the reference before the amount', () => {
    const tx = makeTransaction({ amount: -900, reference: '4711' })
    const inv = makeSupplierInvoice({ status: 'registered', remaining_amount: 1000, payment_reference: '4711', supplier })
    expect(supplierInvoiceMatchReading(tx, inv)).toBe('payment_reference')
  })

  it('names the giro the payment went to, then the credit period, then the name', () => {
    const inv = makeSupplierInvoice({
      status: 'registered',
      total: 1000,
      remaining_amount: 1000,
      invoice_date: '2026-11-01',
      due_date: '2026-11-30',
      supplier,
    })
    const toGiro = makeTransaction({ amount: -1000, date: '2026-11-20', counterparty_account: '999-0003' })
    expect(supplierInvoiceMatchReading(toGiro, inv)).toBe('amount_bankgiro')
    const inPeriod = makeTransaction({ amount: -1000, date: '2026-11-20', description: 'Betalning' })
    expect(supplierInvoiceMatchReading(inPeriod, inv)).toBe('amount_date')
    const byName = makeTransaction({ amount: -998, date: '2027-02-01', description: 'EXEMPELROR' })
    expect(supplierInvoiceMatchReading(byName, { ...inv, supplier: { ...supplier, name: 'Exempelror' } })).toBe('fuzzy_name')
  })

  it('is null when nothing ties the payment to the invoice, or the invoice takes no payment', () => {
    const inv = makeSupplierInvoice({ status: 'registered', remaining_amount: 1000, invoice_date: '2026-11-01', due_date: '2026-11-30', supplier })
    expect(supplierInvoiceMatchReading(makeTransaction({ amount: -400, date: '2026-11-20' }), inv)).toBeNull()
    const paid = makeSupplierInvoice({ status: 'paid', remaining_amount: 1000, payment_reference: '4711', supplier })
    expect(supplierInvoiceMatchReading(makeTransaction({ amount: -1000, reference: '4711' }), paid)).toBeNull()
  })
})

describe('supplierInvoiceMatchLevel (how sure a bank row is the payment)', () => {
  const supplier = makeSupplier({ name: 'Exempelrör AB', bankgiro: '999-0003', plusgiro: null })
  const inv = makeSupplierInvoice({
    status: 'overdue',
    total: 1000,
    remaining_amount: 1000,
    currency: 'SEK',
    invoice_date: '2026-11-01',
    due_date: '2026-11-30',
    payment_reference: '4711',
    supplier,
  })

  it('is exakt when the OCR names the invoice and the row pays what is left to the öre', () => {
    expect(supplierInvoiceMatchLevel(makeTransaction({ amount: -1000, reference: '4711', date: '2027-01-20' }), inv)).toBe('exakt')
  })

  it('has no level for an OCR payment of another amount: a part payment does not pay it', () => {
    expect(supplierInvoiceMatchLevel(makeTransaction({ amount: -400, reference: '4711' }), inv)).toBeNull()
  })

  it('is stark for what is left paid to the supplier’s giro, however late', () => {
    expect(supplierInvoiceMatchLevel(makeTransaction({ amount: -1000, date: '2027-02-10', counterparty_account: '999-0003' }), inv)).toBe('stark')
  })

  it('is trolig for the amount inside the credit period, and for the name within five kronor', () => {
    const noOcr = { ...inv, payment_reference: null }
    expect(supplierInvoiceMatchLevel(makeTransaction({ amount: -1000, date: '2026-11-20', description: 'Betalning' }), noOcr)).toBe('trolig')
    const named = { ...noOcr, supplier: { ...supplier, name: 'Exempelror' } }
    expect(supplierInvoiceMatchLevel(makeTransaction({ amount: -998, date: '2027-02-01', description: 'EXEMPELROR' }), named)).toBe('trolig')
  })

  it('is null for the amount alone after the credit period: no pass holds', () => {
    const noOcr = { ...inv, payment_reference: null }
    expect(supplierInvoiceMatchLevel(makeTransaction({ amount: -1000, date: '2027-01-20', description: 'Betalning' }), noOcr)).toBeNull()
  })
})
