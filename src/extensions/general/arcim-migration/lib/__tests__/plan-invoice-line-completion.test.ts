import { describe, it, expect } from 'vitest'
import type { SalesInvoiceDto } from '@/lib/providers/dto'
import { mapBLToSalesInvoice } from '@/lib/providers/bjornlunden/mapper'
import { planInvoiceLineCompletion, type CandidateRow } from '../complete-invoice-lines'
import { nameVoucherRows } from '../voucher-row-names'

/**
 * The per-invoice planner the hourly completion worker runs on every joined,
 * hydrated invoice: write the rows only when the provider's total agrees with
 * the stored one and the rows add up to the header the same payload
 * established, and overwrite the header VAT split only when the stored split
 * holds no evidence (the pre-#1745 shape or a null rate).
 */

const amount = (value: number, currencyCode = 'SEK') => ({ value, currencyCode })

/** A hydrated Fortnox-shaped invoice: 1 000 kr net, 25 % VAT, 1 250 kr total. */
function providerInvoice(overrides: Partial<SalesInvoiceDto> = {}): SalesInvoiceDto {
  return {
    id: '1001',
    invoiceNumber: '1001',
    issueDate: '2026-03-14',
    currencyCode: 'SEK',
    status: 'paid',
    supplier: { name: 'Leverantör AB', identifications: [] },
    customer: { name: 'Kund AB', identifications: [] },
    lines: [
      {
        id: '1',
        description: 'Konsulttid',
        quantity: 10,
        unitCode: 'h',
        unitPrice: amount(100),
        lineExtensionAmount: amount(1000),
        taxPercent: 25,
      },
    ],
    taxTotal: { taxAmount: amount(250) },
    legalMonetaryTotal: {
      lineExtensionAmount: amount(1000),
      taxInclusiveAmount: amount(1250),
      payableAmount: amount(1250),
    },
    paymentStatus: { paid: true, balance: amount(0) },
    ...overrides,
  }
}

/** A stored row as the pre-#1745 import left it: 25 % label, 0 kr VAT, no rows. */
function storedRow(overrides: Partial<CandidateRow> = {}): CandidateRow {
  return {
    id: 'inv-1',
    user_id: 'user-1',
    customer_id: 'cust-1',
    invoice_number: '1001',
    invoice_date: '2026-03-14',
    total: 1250,
    subtotal: 1250,
    vat_amount: 0,
    vat_rate: 25,
    vat_treatment: 'standard_25',
    currency: 'SEK',
    exchange_rate: null,
    invoice_items: [],
    ...overrides,
  }
}

function planned(row: CandidateRow, dto: SalesInvoiceDto) {
  const result = planInvoiceLineCompletion(row, dto, 'co-1')
  if (!('plan' in result)) throw new Error(`expected a plan, got ${result.reason}`)
  return result.plan
}

describe('planInvoiceLineCompletion', () => {
  it('plans the rows and fills a header that held no VAT evidence', () => {
    const plan = planned(storedRow(), providerInvoice())

    expect(plan.items).toEqual([{
      sort_order: 1,
      description: 'Konsulttid',
      quantity: 10,
      unit: 'h',
      unit_price: 100,
      line_total: 1000,
      vat_rate: 25,
      vat_amount: 250,
      line_type: 'product',
    }])
    // The RPC stamps invoice_id itself.
    expect(plan.items[0]).not.toHaveProperty('invoice_id')
    expect(plan.header).toEqual({
      subtotal: 1000,
      subtotal_sek: 1000,
      vat_amount: 250,
      vat_amount_sek: 250,
      vat_rate: 25,
      vat_treatment: 'standard_25',
    })
    // Never the total or the status.
    expect(Object.keys(plan.header!)).not.toContain('total')
    expect(Object.keys(plan.header!)).not.toContain('status')
  })

  it('plans the rows but leaves a header whose split is consistent (momsfri)', () => {
    const plan = planned(storedRow({ vat_rate: 0, vat_amount: 0, subtotal: 1250 }), providerInvoice())

    expect(plan.items).toHaveLength(1)
    expect(plan.header).toBeNull()
  })

  it('fills a header whose rate is null (the post-#1745 "source did not say")', () => {
    const plan = planned(storedRow({ vat_rate: null, vat_amount: 0, subtotal: 1250 }), providerInvoice())

    expect(plan.header).toMatchObject({ vat_rate: 25, vat_amount: 250, subtotal: 1000 })
  })

  it('derives the SEK twins from the rate the row already carries', () => {
    const plan = planned(
      storedRow({ currency: 'EUR', exchange_rate: 11.2, total: 1250 }),
      providerInvoice({ currencyCode: 'EUR' }),
    )

    expect(plan.header).toMatchObject({ subtotal: 1000, subtotal_sek: 11200, vat_amount: 250, vat_amount_sek: 2800 })
  })

  it('refuses rows that do not add up to the header the same payload established', () => {
    // Rows priced with VAT inside, summing to the gross, beside a header that
    // was right: storing them would contradict the invoice's own totals.
    const dto = providerInvoice({
      lines: [
        { id: '1', description: 'Mugg', quantity: 1, unitPrice: amount(1250), lineExtensionAmount: amount(1250), taxPercent: 25 },
      ],
    })

    expect(planInvoiceLineCompletion(storedRow(), dto, 'co-1')).toEqual({ reason: 'rowsMismatch' })
  })

  it('tolerates öresavrundning between the rows and the header', () => {
    // Fortnox rounds Total to whole kronor; the header net absorbs the öre.
    const dto = providerInvoice({
      lines: [{ id: '1', description: 'Konsult', quantity: 1, unitPrice: amount(9810), lineExtensionAmount: amount(9810), taxPercent: 25 }],
      taxTotal: { taxAmount: amount(2452.5) },
      legalMonetaryTotal: { lineExtensionAmount: amount(9810.5), taxInclusiveAmount: amount(12263), payableAmount: amount(12263) },
    })

    expect(planned(storedRow({ total: 12263 }), dto).items).toHaveLength(1)
  })

  it('leaves an invoice untouched when the provider total differs from the stored one', () => {
    expect(planInvoiceLineCompletion(storedRow({ total: 1300, subtotal: 1300 }), providerInvoice(), 'co-1'))
      .toEqual({ reason: 'totalMismatch' })
  })

  it('leaves an invoice untouched when the provider states no total in the invoice currency', () => {
    // Its placeholder 0 would otherwise agree with a stored 0 and land rows under it.
    const dto = providerInvoice({ currencyCode: 'EUR', totalUnresolved: true, taxTotal: undefined,
      legalMonetaryTotal: { payableAmount: amount(0, 'EUR'), taxInclusiveAmount: amount(0, 'EUR') } })
    expect(planInvoiceLineCompletion(storedRow({ total: 0, subtotal: 0, currency: 'EUR', exchange_rate: 11.2 }), dto, 'co-1'))
      .toEqual({ reason: 'totalMismatch' })
  })

  it('leaves an invoice untouched when the detail form carries no rows', () => {
    expect(planInvoiceLineCompletion(storedRow(), providerInvoice({ lines: [] }), 'co-1'))
      .toEqual({ reason: 'noLinesAtProvider' })
  })

  it('reverses the rows of a kreditfaktura the way the migration does', () => {
    const plan = planned(
      storedRow({ total: -1250, subtotal: -1250 }),
      providerInvoice({ invoiceTypeCode: '381', status: 'credited' }),
    )

    expect(plan.items[0]).toMatchObject({ quantity: -10, unit_price: 100, line_total: -1000, vat_amount: -250 })
    expect(plan.header).toMatchObject({ subtotal: -1000, vat_amount: -250 })
  })
})

describe('planInvoiceLineCompletion: a Björn Lundén invoice', () => {
  /**
   * GET /customerinvoice/{invoiceNumber} as BL's published schema (Customer
   * invoice) has it: the header, and in `ledgerEntries` the rows of the
   * invoice's own F-series voucher, signed debit positive. The shape of a paid
   * invoice the completion pass gave up on as provider_empty: kundfordran
   * 1510, revenue 3010, utgående moms 2610 and öresavrundning 3740.
   */
  const detail = {
    entityId: 7, invoiceNumber: 42, invoiceDate: '2026-03-14', dueDate: '2026-04-13',
    currency: 'SEK', amount: 12501, amountInLocalCurrency: 12501, amountPaidInLocalCurrency: 12501,
    paid: true, preliminary: false, status: [2], journalId: 'F', journalEntryId: 42, journalEntryDate: '2026-03-14',
    ledgerEntries: [
      { entityId: 1, accountId: '1510', accountName: 'Kundfordringar', amount: 12501, text: '' },
      { entityId: 2, accountId: '3010', accountName: 'Försäljning tjänster', amount: -10000.4, text: '' },
      { entityId: 3, accountId: '2610', accountName: 'Utgående moms 25 %', amount: -2500.1, text: '' },
      { entityId: 4, accountId: '3740', accountName: 'Öres- och kronutjämning', amount: -0.5, text: '' },
    ],
  }
  /** As the import stored it: the gross, no VAT established, no rows. */
  const stored = storedRow({ invoice_number: '42', total: 12501, subtotal: 12501, vat_amount: 0, vat_rate: null })

  it('completes from the rows of its own voucher', () => {
    const plan = planned(stored, mapBLToSalesInvoice(detail))

    expect(plan.items).toEqual([{
      sort_order: 1,
      description: 'Försäljning tjänster',
      quantity: 1,
      unit: 'st',
      unit_price: 10000.4,
      line_total: 10000.4,
      vat_rate: 25,
      vat_amount: 2500.1,
      line_type: 'product',
    }])
    expect(plan.header).toEqual({
      subtotal: 10000.9,
      subtotal_sek: 10000.9,
      vat_amount: 2500.1,
      vat_amount_sek: 2500.1,
      vat_rate: 25,
      vat_treatment: 'standard_25',
    })
  })

  /**
   * The same invoice as BL's detail form answers for it in production: each
   * leg with its account and its amount, and neither `accountName` nor `text`.
   * The first invoice the pass filled got a row with an empty description,
   * and an invoice's rows are written at most once.
   */
  const unnamed = { ...detail, ledgerEntries: detail.ledgerEntries.map(({ entityId, accountId, amount }) => ({ entityId, accountId, amount })) }

  it('never plans a row without a text: one BL names nothing for says its account', () => {
    const plan = planned(stored, mapBLToSalesInvoice(unnamed))

    expect(plan.items).toMatchObject([{ description: '3010', line_total: 10000.4, vat_rate: 25, vat_amount: 2500.1 }])
  })

  it('plans the row under the company\'s own name for the account, once it is named from the chart', async () => {
    const chart = async () => new Map([['3010', 'Arvoden, löpande uppdrag']])

    const plan = planned(stored, await nameVoucherRows(mapBLToSalesInvoice(unnamed), chart))

    expect(plan.items).toEqual([{
      sort_order: 1,
      description: 'Arvoden, löpande uppdrag',
      quantity: 1,
      unit: 'st',
      unit_price: 10000.4,
      line_total: 10000.4,
      vat_rate: 25,
      vat_amount: 2500.1,
      line_type: 'product',
    }])
  })

  it('keeps the name BL sent when it sends one, whatever the chart says', async () => {
    const chart = async () => new Map([['3010', 'Arvoden, löpande uppdrag']])

    const plan = planned(stored, await nameVoucherRows(mapBLToSalesInvoice(detail), chart))

    expect(plan.items).toMatchObject([{ description: 'Försäljning tjänster' }])
  })

  it('names the row of a kreditfaktura the same way, with its amounts reversed', async () => {
    // BL states a credit invoice with a negative amount and the legs turned around.
    const credit = mapBLToSalesInvoice({
      ...detail, amount: -1250, amountInLocalCurrency: -1250, amountPaidInLocalCurrency: 0, paid: false, status: [0],
      ledgerEntries: [
        { entityId: 1, accountId: '1510', amount: -1250 },
        { entityId: 2, accountId: '3010', amount: 1000 },
        { entityId: 3, accountId: '2610', amount: 250 },
      ],
    })
    expect(credit.invoiceTypeCode).toBe('381')
    const storedCredit = storedRow({ invoice_number: '42', total: -1250, subtotal: -1250, vat_amount: 0, vat_rate: null })

    expect(planned(storedCredit, credit).items).toMatchObject([{ description: '3010', line_total: -1000, vat_amount: -250 }])
    const chart = async () => new Map([['3010', 'Arvoden, löpande uppdrag']])
    expect(planned(storedCredit, await nameVoucherRows(credit, chart)).items)
      .toMatchObject([{ description: 'Arvoden, löpande uppdrag', quantity: -1, unit_price: 1000, line_total: -1000, vat_rate: 25, vat_amount: -250 }])
  })
})
