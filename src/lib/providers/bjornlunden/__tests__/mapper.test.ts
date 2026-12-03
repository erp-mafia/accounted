import { describe, it, expect } from 'vitest'
import {
  mapBLToSalesInvoice,
  mapBLToSupplierInvoice,
  mapBLToCustomer,
  mapBLToSupplier,
  mapBLToJournal,
  mapBLToAccountingAccount,
  mapBLToCompanyInformation,
} from '../mapper'

/**
 * Fixture-driven tests against payload shapes captured from the BL sandbox
 * (2026-06), trimmed and inlined below. The shapes matter more than the
 * values: `status` is an ARRAY of numeric codes, customer and supplier use
 * different field names for the same concepts, and journal `amount` carries
 * the debit/credit sign.
 */

// Trimmed + anonymized /customerinvoice/batch item
function salesInvoiceRaw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    entityId: 1,
    amount: 1250.0,
    amountInOriginalCurrency: 1250.0,
    amountInLocalCurrency: 1250.0,
    amountPaidInOriginalCurrency: 0.0,
    amountPaidInLocalCurrency: 0.0,
    currency: 'SEK',
    customerId: '1000',
    customerName: 'Test Kund AB',
    dueDate: '2026-03-13',
    invoiceNumber: 1, // BL sends a NUMBER on the customer side
    invoiceDate: '2026-02-11',
    ocrRef: '133',
    paid: false,
    preliminary: false,
    status: [1],
    ...over,
  }
}

// Trimmed + anonymized /supplierinvoice/batch item
function supplierInvoiceRaw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    entityId: 7,
    amountInLocalCurrency: 1000.0,
    amountPaidInLocalCurrency: 0.0,
    amountRemainingInLocalCurrency: 1000.0,
    currency: 'SEK',
    dueDate: '2025-12-01',
    invoiceDate: '2025-11-01',
    invoiceNumber: '1', // string on the supplier side
    paid: false,
    preliminary: false,
    supplierId: '1000',
    supplierName: 'Leverantör AB',
    status: [1],
    ...over,
  }
}

describe('deriveBLInvoiceStatus via mapBLToSalesInvoice', () => {
  it('paid=false with overdue code [1] → overdue', () => {
    expect(mapBLToSalesInvoice(salesInvoiceRaw()).status).toBe('overdue')
  })

  it('unpaid without codes → booked', () => {
    expect(mapBLToSalesInvoice(salesInvoiceRaw({ status: [0] })).status).toBe('booked')
    expect(mapBLToSalesInvoice(salesInvoiceRaw({ status: [] })).status).toBe('booked')
    expect(mapBLToSalesInvoice(salesInvoiceRaw({ status: undefined })).status).toBe('booked')
  })

  it('paid=true → paid', () => {
    const dto = mapBLToSalesInvoice(salesInvoiceRaw({ paid: true, amountPaidInLocalCurrency: 1250.0 }))
    expect(dto.status).toBe('paid')
    expect(dto.paymentStatus.paid).toBe(true)
    expect(dto.paymentStatus.balance.value).toBe(0)
  })

  it('fully-paid code [2] → paid even when the paid flag lags', () => {
    expect(mapBLToSalesInvoice(salesInvoiceRaw({ status: [2] })).status).toBe('paid')
    expect(mapBLToSalesInvoice(salesInvoiceRaw({ status: [4] })).status).toBe('paid') // overpaid
  })

  it('deleted [5] and customer loss [6] are terminal: win over paid', () => {
    expect(mapBLToSalesInvoice(salesInvoiceRaw({ status: [5], paid: true })).status).toBe('cancelled')
    expect(mapBLToSalesInvoice(salesInvoiceRaw({ status: [6] })).status).toBe('cancelled')
  })

  it('collection codes [7]/[8] → overdue', () => {
    expect(mapBLToSalesInvoice(salesInvoiceRaw({ status: [7] })).status).toBe('overdue')
    expect(mapBLToSalesInvoice(salesInvoiceRaw({ status: [8] })).status).toBe('overdue')
  })

  it('preliminary → draft', () => {
    expect(mapBLToSalesInvoice(salesInvoiceRaw({ preliminary: true, status: [0] })).status).toBe('draft')
  })

  it('maps amounts, customer identification and number-typed invoiceNumber', () => {
    const dto = mapBLToSalesInvoice(salesInvoiceRaw({ amountPaidInLocalCurrency: 250.0 }))
    expect(dto.invoiceNumber).toBe('1')
    expect(dto.id).toBe('1')
    expect(dto.issueDate).toBe('2026-02-11')
    expect(dto.dueDate).toBe('2026-03-13')
    expect(dto.legalMonetaryTotal.payableAmount.value).toBe(1250)
    expect(dto.paymentStatus.balance.value).toBe(1000) // 1250 - 250
    expect(dto.customer.name).toBe('Test Kund AB')
    expect(dto.customer.identifications).toEqual([{ id: '1000', schemeId: 'BL:CUSTOMER_ID' }])
  })
})

describe('mapBLToSalesInvoice: the rows of the invoice\'s own voucher (ledgerEntries)', () => {
  // The detail form (GET /customerinvoice/{invoiceNumber}) as BL's published
  // schema has it: `ledgerEntries` are the verifikat's rows, debit positive.
  const leg = (accountId: string, amount: number, accountName = '') => ({ entityId: 1, accountId, accountName, amount, text: '' })
  const detail = (ledgerEntries: unknown[], over: Record<string, unknown> = {}) =>
    salesInvoiceRaw({ amountInLocalCurrency: 1250.0, amount: 1250.0, ledgerEntries, ...over })

  it('reads the revenue legs as rows and the utgående moms legs as the VAT', () => {
    const dto = mapBLToSalesInvoice(detail([
      leg('1510', 1250, 'Kundfordringar'),
      leg('3010', -600, 'Försäljning tjänster'),
      leg('3012', -400, 'Försäljning varor'),
      leg('2610', -250, 'Utgående moms 25 %'),
    ]))
    expect(dto.lines).toEqual([
      { id: '1', description: 'Försäljning tjänster', lineExtensionAmount: { value: 600, currencyCode: 'SEK' }, taxPercent: 25, accountNumber: '3010', voucherRow: true },
      { id: '2', description: 'Försäljning varor', lineExtensionAmount: { value: 400, currencyCode: 'SEK' }, taxPercent: 25, accountNumber: '3012', voucherRow: true },
    ])
    expect(dto.taxTotal?.taxAmount.value).toBe(250)
    expect(dto.legalMonetaryTotal.lineExtensionAmount?.value).toBe(1000)
  })

  it('states no description for a row BL names nothing for, and marks it for the importer to name', () => {
    // BL's detail form as it answers in production: a leg with an account and
    // an amount, and neither accountName nor text. The mapper has no chart, so
    // it invents no name: the row says which account it is and that it is one.
    const dto = mapBLToSalesInvoice(detail([
      { entityId: 1, accountId: '1510', amount: 1250 },
      { entityId: 2, accountId: '3011', amount: -1000 },
      { entityId: 3, accountId: '2610', amount: -250 },
    ]))
    expect(dto.lines).toEqual([
      { id: '1', lineExtensionAmount: { value: 1000, currencyCode: 'SEK' }, taxPercent: 25, accountNumber: '3011', voucherRow: true },
    ])
    expect(dto.lines[0].description).toBeUndefined()
    // Empty strings and nulls are no name either.
    const blank = mapBLToSalesInvoice(detail([
      { entityId: 1, accountId: '1510', accountName: null, amount: 1250, text: null },
      { entityId: 2, accountId: '3011', accountName: ' ', amount: -1000, text: '' },
      { entityId: 3, accountId: '2610', accountName: '', amount: -250, text: '' },
    ]))
    expect(blank.lines[0].description).toBeUndefined()
  })

  it('names a row by its legs\' text when BL sends no account name', () => {
    const dto = mapBLToSalesInvoice(detail([
      { entityId: 1, accountId: '1510', amount: 1250, text: 'Faktura 1' },
      { entityId: 2, accountId: '3011', amount: -1000, text: 'Konsultarvode mars' },
      { entityId: 3, accountId: '2610', amount: -250 },
    ]))
    expect(dto.lines).toMatchObject([{ description: 'Konsultarvode mars', accountNumber: '3011', voucherRow: true }])
  })

  it('leaves the öresavrundning in the total and a debited account as a negative row', () => {
    const dto = mapBLToSalesInvoice(detail([
      leg('1510', 1251, 'Kundfordringar'),
      leg('3010', -1100.4, 'Försäljning'),
      leg('3730', 100, 'Lämnade rabatter'),
      leg('2610', -250.1),
      leg('3740', -0.5, 'Öres- och kronutjämning'),
    ], { amountInLocalCurrency: 1251.0 }))
    expect(dto.lines.map((line) => [line.description, line.lineExtensionAmount.value])).toEqual([
      ['Försäljning', 1100.4], ['Lämnade rabatter', -100],
    ])
    expect(dto.taxTotal?.taxAmount.value).toBe(250.1)
  })

  it('reads each revenue account once: a leg reversed and booked again counts at its net', () => {
    const dto = mapBLToSalesInvoice(detail([
      leg('1510', 1250), leg('3010', -1000, 'Försäljning'), leg('2610', -250),
      leg('1510', -1250), leg('3010', 1000, 'Försäljning'), leg('2610', 250),
      leg('1510', 1375), leg('3010', -1100, 'Försäljning'), leg('2610', -275),
    ], { amountInLocalCurrency: 1375.0 }))
    expect(dto.lines).toMatchObject([{ description: 'Försäljning', lineExtensionAmount: { value: 1100 }, taxPercent: 25 }])
    expect(dto.taxTotal?.taxAmount.value).toBe(275)
  })

  it('takes nothing from a sale with no utgående moms: the voucher does not say why', () => {
    // Momsfri, an EU sale or an export: the treatment a kreditfaktura would copy is not on it.
    const dto = mapBLToSalesInvoice(detail([leg('1510', 1250), leg('3308', -1250, 'Försäljning tjänster till annat EU-land')]))
    expect(dto.lines).toEqual([])
    expect(dto.taxTotal).toBeUndefined()

    // Utgående moms booked and reversed nets to none: the same sale.
    const rebookedAsExport = mapBLToSalesInvoice(detail([
      leg('1510', 1250), leg('3010', -1000), leg('2610', -250),
      leg('1510', -1250), leg('3010', 1000), leg('2610', 250),
      leg('1510', 1000), leg('3105', -1000),
    ], { amountInLocalCurrency: 1000.0, amount: 1000.0 }))
    expect(rebookedAsExport.lines).toEqual([])
    expect(rebookedAsExport.taxTotal).toBeUndefined()
  })

  it('takes nothing from a ledger with a leg that is not the sale', () => {
    const nothing = (ledgerEntries: unknown[], total = 1250) => {
      const dto = mapBLToSalesInvoice(detail(ledgerEntries, { amountInLocalCurrency: total, amount: total }))
      return { lines: dto.lines, vat: dto.taxTotal }
    }
    const none = { lines: [], vat: undefined }
    // A periodisering: the revenue moved to förutbetalda intäkter.
    expect(nothing([leg('1510', 1250), leg('3010', -1000), leg('2610', -250), leg('3010', 1000), leg('2970', -1000)])).toEqual(none)
    // A stock leg.
    expect(nothing([leg('1510', 1250), leg('3010', -1000), leg('2610', -250), leg('4990', 600), leg('1460', -600)])).toEqual(none)
    // Punktskatt is not VAT.
    expect(nothing([leg('1510', 1350), leg('3010', -1000), leg('2610', -250), leg('2660', -100)], 1350)).toEqual(none)
    // A kvittning against a leverantörsskuld: the kundfordran is not the invoice's total.
    expect(nothing([leg('1510', 1450), leg('2440', -200), leg('3010', -1000), leg('2610', -250)])).toEqual(none)
  })

  it('reads a payload that states its VAT as before, without the voucher', () => {
    const dto = mapBLToSalesInvoice(detail([leg('1510', 1250), leg('3010', -1000), leg('2610', -250)], { vatAmount: 250 }))
    expect(dto.lines).toEqual([])
    expect(dto.taxTotal?.taxAmount.value).toBe(250)
  })

  it('reads a credit invoice with its signs', () => {
    const dto = mapBLToSalesInvoice(detail(
      [leg('1510', -1250), leg('3010', 1000), leg('2610', 250)],
      { amountInLocalCurrency: -1250.0, amount: -1250.0 },
    ))
    expect(dto.invoiceTypeCode).toBe('381')
    expect(dto.lines).toMatchObject([{ lineExtensionAmount: { value: -1000 }, taxPercent: 25 }])
    expect(dto.taxTotal?.taxAmount.value).toBe(-250)
  })

  it('keeps the VAT but no rows when one rate cannot give each row its VAT', () => {
    // Two rates, and a momsfri row beside a taxed one: the voucher states each
    // rate's sum, never which row carries it.
    const twoRates = mapBLToSalesInvoice(detail(
      [leg('1510', 1830), leg('3010', -1000), leg('3020', -500), leg('2610', -250), leg('2620', -80)],
      { amountInLocalCurrency: 1830.0 },
    ))
    expect(twoRates.lines).toEqual([])
    expect(twoRates.taxTotal?.taxAmount.value).toBe(330)

    const momsfriRow = mapBLToSalesInvoice(detail(
      [leg('1510', 1450), leg('3010', -1000), leg('3990', -200), leg('2610', -250)],
      { amountInLocalCurrency: 1450.0 },
    ))
    expect(momsfriRow.lines).toEqual([])
    expect(momsfriRow.taxTotal?.taxAmount.value).toBe(250)

    // A krona or more on 3740 is no öresavrundning: the rows would not reach the header's net.
    const bigRounding = mapBLToSalesInvoice(detail(
      [leg('1510', 1252), leg('3010', -1000), leg('2610', -250), leg('3740', -2)],
      { amountInLocalCurrency: 1252.0 },
    ))
    expect(bigRounding.lines).toEqual([])
    expect(bigRounding.taxTotal?.taxAmount.value).toBe(250)

    // An öre per row adds up past a krona over enough rows: still no rows.
    const manyRows = Array.from({ length: 101 }, (_, i) => leg(String(3000 + i), -4))
    const offByAKrona = mapBLToSalesInvoice(detail(
      [leg('1510', 503.99), ...manyRows, leg('2610', -99.99)],
      { amountInLocalCurrency: 503.99 },
    ))
    expect(offByAKrona.lines).toEqual([])
    expect(offByAKrona.taxTotal?.taxAmount.value).toBe(99.99)
  })

  it('takes nothing from entries that are not the invoice\'s whole voucher', () => {
    const unread = (ledgerEntries: unknown[]) => {
      const dto = mapBLToSalesInvoice(detail(ledgerEntries))
      return { lines: dto.lines, vat: dto.taxTotal }
    }
    const none = { lines: [], vat: undefined }
    // The payment on the same ledger: the kundfordran legs no longer come to the total.
    expect(unread([leg('1510', 1250), leg('3010', -1000), leg('2610', -250), leg('1930', 1250), leg('1510', -1250)])).toEqual(none)
    // Part of the voucher only: it does not balance.
    expect(unread([leg('1510', 1250), leg('3010', -1000)])).toEqual(none)
    // A leg without an amount or an account.
    expect(unread([leg('1510', 1250), { accountId: '3010' }, leg('2610', -250)])).toEqual(none)
    expect(unread([leg('1510', 1250), leg('', -1000), leg('2610', -250)])).toEqual(none)
    // No voucher at all: the list form.
    expect(unread([])).toEqual(none)
    expect(mapBLToSalesInvoice(salesInvoiceRaw()).lines).toEqual([])
  })

  it('takes nothing from a foreign invoice\'s ledger, which is in kronor', () => {
    const dto = mapBLToSalesInvoice(detail([leg('1510', 1250), leg('3010', -1000), leg('2610', -250)], { currency: 'EUR' }))
    expect(dto.lines).toEqual([])
    expect(dto.taxTotal).toBeUndefined()
  })
})

describe('mapBLToSupplierInvoice: the rows of the invoice\'s own voucher (ledgerEntries)', () => {
  // The detail form (GET /supplierinvoice/byId/{id}) as BL's published schema
  // has it: `ledgerEntries` are the verifikat's rows, debit positive.
  const leg = (accountId: string, amount: number, accountName = '') => ({ entityId: 1, accountId, accountName, amount, text: '' })
  const detail = (ledgerEntries: unknown[], total = 1250, over: Record<string, unknown> = {}) =>
    supplierInvoiceRaw({ amountInLocalCurrency: total, amountRemainingInLocalCurrency: total, ledgerEntries, ...over })
  const nothing = (dto: ReturnType<typeof mapBLToSupplierInvoice>) => ({ lines: dto.lines, vat: dto.taxTotal })
  const none = { lines: [], vat: undefined }

  it('reads the cost legs as rows and the ingående moms legs as the VAT', () => {
    const dto = mapBLToSupplierInvoice(detail([leg('2440', -1250), leg('2641', 250), leg('6530', 1000, 'Redovisningstjänster')]))
    expect(dto.lines).toEqual([{
      id: '1', description: 'Redovisningstjänster', lineExtensionAmount: { value: 1000, currencyCode: 'SEK' },
      taxPercent: 0.25, taxAmount: { value: 250, currencyCode: 'SEK' }, accountNumber: '6530', voucherRow: true,
    }])
    expect(dto.taxTotal?.taxAmount.value).toBe(250)
    expect(dto.legalMonetaryTotal.lineExtensionAmount?.value).toBe(1000)
  })

  it('states no description for a row BL names nothing for, and marks it for the importer to name', () => {
    // As on the customer side: a leg with neither accountName nor text.
    const dto = mapBLToSupplierInvoice(detail([
      { entityId: 1, accountId: '2440', amount: -1250 },
      { entityId: 2, accountId: '2641', amount: 250 },
      { entityId: 3, accountId: '6530', amount: 1000 },
    ]))
    expect(dto.lines).toEqual([{
      id: '1', lineExtensionAmount: { value: 1000, currencyCode: 'SEK' },
      taxPercent: 0.25, taxAmount: { value: 250, currencyCode: 'SEK' }, accountNumber: '6530', voucherRow: true,
    }])
    expect(dto.lines[0].description).toBeUndefined()
  })

  it('spreads the VAT booked onto several rows at the highest rate, to the öre', () => {
    const dto = mapBLToSupplierInvoice(detail([leg('2440', -1250), leg('2641', 250), leg('5410', 600), leg('6110', 400)]))
    expect(dto.lines).toMatchObject([
      { accountNumber: '5410', lineExtensionAmount: { value: 600 }, taxPercent: 0.25, taxAmount: { value: 150 } },
      { accountNumber: '6110', lineExtensionAmount: { value: 400 }, taxPercent: 0.25, taxAmount: { value: 100 } },
    ])
    // 25 % of each row rounds to 25,01 + 25,01; the rows carry the 50,01 booked.
    const rounded = mapBLToSupplierInvoice(detail([leg('2440', -250.05), leg('2641', 50.01), leg('6530', 100.02), leg('6110', 100.02)], 250.05))
    expect(rounded.lines.map((line) => line.taxAmount?.value ?? 0).reduce((sum, v) => sum + v, 0)).toBeCloseTo(50.01, 2)
  })

  it('keeps the VAT but no rows when several rows could be a mix of rates', () => {
    // 300 kr on 2 500 kr reads as 12 %, or as 25 % on one row and 0 % on the other.
    const dto = mapBLToSupplierInvoice(detail([leg('2440', -2800), leg('2641', 300), leg('5410', 1200), leg('6310', 1300)], 2800))
    expect(dto.lines).toEqual([])
    expect(dto.taxTotal?.taxAmount.value).toBe(300)
    // 480 kr at 25 % beside 520 kr without VAT books 120 kr: 12 % of the whole.
    expect(mapBLToSupplierInvoice(detail([leg('2440', -1120), leg('2641', 120), leg('5410', 480), leg('6310', 520)], 1120)).lines).toEqual([])
  })

  it('names the invoice\'s own verifikat, so the import links it to the SIE copy', () => {
    const dto = mapBLToSupplierInvoice(detail([leg('2440', -1250), leg('2641', 250), leg('6530', 1000)], 1250,
      { journalId: 'L', journalEntryId: 12, journalEntryDate: '2026-06-01' }))
    expect(dto.sourceVoucher).toEqual({ series: 'L', number: 12, date: '2026-06-01' })
    expect(mapBLToSupplierInvoice(supplierInvoiceRaw()).sourceVoucher).toBeUndefined()
  })

  it('reads a kreditfaktura with its signs', () => {
    const dto = mapBLToSupplierInvoice(detail([leg('2440', 1250), leg('2641', -250), leg('5410', -1000)], -1250))
    expect(dto.invoiceTypeCode).toBe('381')
    expect(dto.lines).toMatchObject([{ lineExtensionAmount: { value: -1000 }, taxPercent: 0.25, taxAmount: { value: -250 } }])
    expect(dto.taxTotal?.taxAmount.value).toBe(-250)
  })

  it('keeps the VAT but no rows when no legal rate gives the rows the VAT booked', () => {
    // A car lease with half its VAT deducted, beside a row with none.
    const dto = mapBLToSupplierInvoice(detail(
      [leg('2441', -3516), leg('2641', 359.06), leg('3740', 0.45), leg('5615', 3096.49), leg('6991', 60)], 3516,
    ))
    expect(dto.lines).toEqual([])
    expect(dto.taxTotal?.taxAmount.value).toBe(359.06)
  })

  it('takes nothing from a ledger with a leg that is not the purchase', () => {
    // The skattekonto, the bank, a periodisering, an accrual, a reverse-charge pair.
    expect(nothing(mapBLToSupplierInvoice(detail([leg('1630', 1250), leg('2440', -1250)])))).toEqual(none)
    expect(nothing(mapBLToSupplierInvoice(detail([leg('1930', 1250), leg('2440', -1250)])))).toEqual(none)
    expect(nothing(mapBLToSupplierInvoice(detail(
      [leg('1720', -4492), leg('2441', -3566), leg('2641', 364.12), leg('3740', -0.2), leg('5615', 3142.08), leg('5615', 4492), leg('6991', 60)], 3566,
    )))).toEqual(none)
    expect(nothing(mapBLToSupplierInvoice(detail([leg('2441', -1250), leg('2641', 250), leg('2990', 1000)])))).toEqual(none)
    expect(nothing(mapBLToSupplierInvoice(detail([leg('2440', -1250), leg('5420', 1250), leg('2645', 312.5), leg('2614', -312.5)])))).toEqual(none)
    // Vilande moms waits for a later event: the booking is not done.
    expect(nothing(mapBLToSupplierInvoice(detail([leg('2440', -1250), leg('2648', 250), leg('6530', 1000)])))).toEqual(none)
    // A kvittning against a kundfordran: the leverantörsskuld is not the invoice's total.
    expect(nothing(mapBLToSupplierInvoice(detail([leg('2440', -1450), leg('1510', 200), leg('6530', 1000), leg('2641', 250)])))).toEqual(none)
    // The payment on the same ledger.
    expect(nothing(mapBLToSupplierInvoice(detail([leg('2440', -1250), leg('2641', 250), leg('6530', 1000), leg('2440', 1250), leg('1930', -1250)])))).toEqual(none)
  })

  it('takes nothing from a foreign invoice\'s ledger, and reads a payload that states its VAT as before', () => {
    expect(nothing(mapBLToSupplierInvoice(detail([leg('2440', -1250), leg('2641', 250), leg('6530', 1000)], 1250, { currency: 'EUR' })))).toEqual(none)
    const stated = mapBLToSupplierInvoice(detail([leg('2440', -1250), leg('2641', 250), leg('6530', 1000)], 1250, { vatAmount: 250 }))
    expect(stated.lines).toEqual([])
    expect(stated.taxTotal?.taxAmount.value).toBe(250)
  })
})

describe('mapBLToSupplierInvoice', () => {
  it('balance comes from amountRemainingInLocalCurrency', () => {
    const dto = mapBLToSupplierInvoice(
      supplierInvoiceRaw({ amountPaidInLocalCurrency: 400.0, amountRemainingInLocalCurrency: 600.0 }),
    )
    expect(dto.paymentStatus.balance.value).toBe(600)
    expect(dto.paymentStatus.paid).toBe(false)
  })

  it('falls back to total − paid when amountRemaining is absent', () => {
    const dto = mapBLToSupplierInvoice(
      supplierInvoiceRaw({ amountPaidInLocalCurrency: 400.0, amountRemainingInLocalCurrency: undefined }),
    )
    expect(dto.paymentStatus.balance.value).toBe(600)
  })

  it('maps supplier identification and entityId as id', () => {
    const dto = mapBLToSupplierInvoice(supplierInvoiceRaw())
    expect(dto.id).toBe('7')
    expect(dto.invoiceNumber).toBe('1')
    expect(dto.supplier.name).toBe('Leverantör AB')
    expect(dto.supplier.identifications).toEqual([{ id: '1000', schemeId: 'BL:SUPPLIER_ID' }])
    expect(dto.status).toBe('overdue') // status [1] + unpaid
  })

  it('deleted code [5] → cancelled', () => {
    expect(mapBLToSupplierInvoice(supplierInvoiceRaw({ status: [5] })).status).toBe('cancelled')
  })
})

describe('mapBLToCustomer: customer-side field names', () => {
  // Trimmed /customer item: organisationNumber + zip (NOT organisationId/zipCode)
  const raw: Record<string, unknown> = {
    entityId: 1,
    id: '1000',
    name: 'test gubbe',
    organisationNumber: '1234567890',
    street: '',
    box: 'Chillsgatan 26A',
    zip: '11539',
    city: 'Stockholm',
    country: 'Sverige',
    phone: '0700000000',
    email: 'kund@example.com',
    currency: 'SEK',
    vatNumber: '',
    paymentTerms: '30', // string in BL
    closed: false,
  }

  it('maps id, orgnr, address, contact and payment terms', () => {
    const dto = mapBLToCustomer(raw)
    expect(dto.id).toBe('1000')
    expect(dto.customerNumber).toBe('1000')
    expect(dto.party.name).toBe('test gubbe')
    expect(dto.party.identifications).toEqual([{ id: '1234567890', schemeId: 'SE:ORGNR' }])
    expect(dto.party.postalAddress?.postalZone).toBe('11539')
    expect(dto.party.postalAddress?.additionalStreetName).toBe('Chillsgatan 26A')
    expect(dto.party.contact?.email).toBe('kund@example.com')
    expect(dto.defaultPaymentTermsDays).toBe(30)
    expect(dto.active).toBe(true)
  })

  it('closed → inactive', () => {
    expect(mapBLToCustomer({ ...raw, closed: true }).active).toBe(false)
  })
})

describe('mapBLToSupplier: supplier-side field names', () => {
  // Trimmed /supplier item: organisationId + zipCode + vatNr (NOT organisationNumber/zip/vatNumber)
  const raw: Record<string, unknown> = {
    entityId: 1,
    id: '1000',
    name: 'Leverantör AB',
    organisationId: '5512345678',
    address1: 'Östermalmsgatan 26 A',
    address2: 'C/O Test',
    zipCode: '11426',
    city: 'STOCKHOLM',
    countryCode: 'SE',
    email: 'leverantor@example.com',
    bg: '55555555',
    pg: null,
    iban: null,
    vatNr: 'SE551234567801',
    paymentTerms: '30',
    closed: false,
  }

  it('maps orgnr, address, giro and VAT number from supplier-flavored fields', () => {
    const dto = mapBLToSupplier(raw)
    expect(dto.id).toBe('1000')
    expect(dto.party.identifications).toEqual([{ id: '5512345678', schemeId: 'SE:ORGNR' }])
    expect(dto.party.postalAddress?.streetName).toBe('Östermalmsgatan 26 A')
    expect(dto.party.postalAddress?.postalZone).toBe('11426')
    expect(dto.party.postalAddress?.countryCode).toBe('SE')
    expect(dto.vatNumber).toBe('SE551234567801')
    expect(dto.bankGiro).toBe('55555555')
    expect(dto.plusGiro).toBeNull()
    expect(dto.defaultPaymentTermsDays).toBe(30)
  })
})

describe('mapBLToJournal: amount sign convention', () => {
  it('positive amount → debit, negative → credit', () => {
    const dto = mapBLToJournal({
      entityId: 40748,
      journalId: 'B',
      journalEntryId: 3,
      journalEntryDate: '2025-01-08',
      journalEntryText: 'Banköverföring',
      financialYearId: 9,
      ledgerEntries: [
        { accountId: '1930', amount: -21600.0, text: '' },
        { accountId: '1681', amount: 21600.0, text: '' },
      ],
      totalDebitSum: 21600.0,
      totalCreditSum: 21600.0,
    })

    expect(dto.entries).toHaveLength(2)
    expect(dto.entries[0]).toMatchObject({ accountNumber: '1930', debit: 0, credit: 21600 })
    expect(dto.entries[1]).toMatchObject({ accountNumber: '1681', debit: 21600, credit: 0 })
    expect(dto.totalDebit?.value).toBe(21600)
    expect(dto.totalCredit?.value).toBe(21600)
  })

  it('tolerates empty ledgerEntries (sandbox has bare journal entries)', () => {
    const dto = mapBLToJournal({
      entityId: 1,
      journalEntryId: 206,
      journalEntryDate: '2025-02-11',
      ledgerEntries: [],
    })
    expect(dto.entries).toEqual([])
    expect(dto.totalDebit?.value).toBe(0)
  })
})

describe('mapBLToAccountingAccount', () => {
  it("prefers BL's own type field (income→revenue, cost→expense)", () => {
    expect(mapBLToAccountingAccount({ id: '3010', name: 'Försäljning', type: 'income' }).type).toBe('revenue')
    expect(mapBLToAccountingAccount({ id: '8999', name: 'Årets resultat', type: 'cost' }).type).toBe('expense')
    expect(mapBLToAccountingAccount({ id: '1930', name: 'Företagskonto', type: 'asset' }).type).toBe('asset')
    expect(mapBLToAccountingAccount({ id: '2440', name: 'Leverantörsskulder', type: 'liability' }).type).toBe('liability')
  })

  it('covers off-plan accounts via the type field where ranges cannot', () => {
    // 0099 "Konvertering" is below the 1xxx asset range
    expect(mapBLToAccountingAccount({ id: '0099', name: 'Konvertering', type: 'asset' }).type).toBe('asset')
  })

  it('falls back to BAS ranges when type is missing', () => {
    expect(mapBLToAccountingAccount({ id: '1510', name: 'Kundfordringar' }).type).toBe('asset')
    expect(mapBLToAccountingAccount({ id: '2610', name: 'Utgående moms' }).type).toBe('liability')
    expect(mapBLToAccountingAccount({ id: '3010', name: 'Försäljning' }).type).toBe('revenue')
    expect(mapBLToAccountingAccount({ id: '6570', name: 'Bankkostnader' }).type).toBe('expense')
  })

  it('maps vatCode, sruCode and closed flag', () => {
    const dto = mapBLToAccountingAccount({
      id: '1930',
      name: 'Företagskonto',
      vatCode: '0',
      sruCode: '7281',
      closed: true,
      type: 'asset',
    })
    expect(dto.accountNumber).toBe('1930')
    expect(dto.vatCode).toBe('0')
    expect(dto.sruCode).toBe('7281')
    expect(dto.active).toBe(false)
  })
})

describe('mapBLToCompanyInformation: /details shape', () => {
  it('maps name, orgnr and preferredSettings.currency', () => {
    const dto = mapBLToCompanyInformation({
      entityId: 1,
      name: 'Arcim TEST',
      orgNumber: '5595386219',
      street: '',
      box: 'Östermalmsgatan 26A',
      zip: '114 26',
      city: 'Stockholm',
      country: 'Sverige',
      email: 'info@example.com',
      vatNumber: '',
      preferredSettings: { currency: 'SEK', activeFinancialYear: '202501' },
    })

    expect(dto.companyName).toBe('Arcim TEST')
    expect(dto.organizationNumber).toBe('5595386219')
    expect(dto.baseCurrency).toBe('SEK')
    expect(dto.address?.postalZone).toBe('114 26')
    expect(dto.legalEntity?.companyIdSchemeId).toBe('SE:ORGNR')
  })

  it('defaults currency to SEK when preferredSettings is absent', () => {
    expect(mapBLToCompanyInformation({ name: 'X' }).baseCurrency).toBe('SEK')
  })
})
