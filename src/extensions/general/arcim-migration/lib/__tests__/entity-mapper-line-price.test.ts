import { describe, expect, it } from 'vitest'
import { mapFortnoxToSalesInvoice } from '@/lib/providers/fortnox/mapper'
import { mapVismaToSalesInvoice } from '@/lib/providers/visma/mapper'
import { mapBrioxToSalesInvoice } from '@/lib/providers/briox/mapper'
import { computeLineNet } from '@/lib/bookkeeping/invoice-line-amounts'
import { equalOre } from '@/lib/money'
import { mapSalesInvoice } from '../entity-mapper'

/**
 * From a provider's own invoice payload to the stored invoice_items row. The
 * source's net is the row's booked figure, so line_total and vat_amount must
 * come out as the source states them, and quantity x price less the discount
 * must reproduce that net the way the invoice code and the Peppol export
 * compute it (computeLineNet, LINE_TOTAL_MISMATCH, PEPPOL-EN16931-R120).
 */

type Item = Record<string, unknown>

function fortnoxItems(rows: Record<string, unknown>[], header: Record<string, unknown> = {}): Item[] {
  const dto = mapFortnoxToSalesInvoice({
    DocumentNumber: 501,
    InvoiceDate: '2026-11-02',
    DueDate: '2026-12-02',
    Currency: 'SEK',
    VATIncluded: false,
    Total: 0,
    Balance: 0,
    InvoiceRows: rows,
    ...header,
  })
  return mapSalesInvoice(dto, 'user-1', 'company-1', 'customer-1').items
}

function vismaItems(rows: Record<string, unknown>[], header: Record<string, unknown> = {}): Item[] {
  const dto = mapVismaToSalesInvoice({
    Id: 'v-1',
    InvoiceNumber: 7001,
    InvoiceDate: '2026-11-02',
    CurrencyCode: 'SEK',
    TotalAmount: 0,
    TotalVatAmount: 0,
    RemainingAmount: 0,
    PaymentStatus: 0,
    InvoiceCustomerName: 'Kund AB',
    Rows: rows,
    ...header,
  })
  return mapSalesInvoice(dto, 'user-1', 'company-1', 'customer-1').items
}

function brioxItems(rows: Record<string, unknown>[]): Item[] {
  const dto = mapBrioxToSalesInvoice({
    id: 'b-1',
    invoice_number: '9001',
    invoice_date: '2026-11-02',
    due_date: '2026-12-02',
    currency_code: 'SEK',
    total_amount: 0,
    balance: 0,
    rows,
  })
  return mapSalesInvoice(dto, 'user-1', 'company-1', 'customer-1').items
}

/** The stored row multiplies out to its own line_total. */
function expectMultipliesOut(item: Item): void {
  const net = computeLineNet(
    Number(item.quantity),
    Number(item.unit_price),
    Number(item.discount_percent ?? 0),
  )
  expect(equalOre(net, Number(item.line_total))).toBe(true)
}

describe('mapSalesInvoice: a Fortnox row', () => {
  it('carries a percentage discount', () => {
    const [item] = fortnoxItems([
      { RowId: 1, Description: 'T-shirt', DeliveredQuantity: '14', Price: 159.2, PriceExcludingVAT: 159.2, Total: 1783.04, TotalExcludingVAT: 1783.04, VAT: 25, Discount: 20, DiscountType: 'PERCENT' },
    ])

    expect(item).toMatchObject({ quantity: 14, unit_price: 159.2, discount_percent: 20, line_total: 1783.04, vat_amount: 445.76 })
    expectMultipliesOut(item)
  })

  it('reads a discount stated as an amount off the row net', () => {
    const [item] = fortnoxItems([
      { RowId: 1, Description: 'Konsulttid', DeliveredQuantity: '3', Price: 500, Total: 1350, VAT: 25, Discount: 150, DiscountType: 'AMOUNT' },
    ])

    expect(item).toMatchObject({ quantity: 3, unit_price: 500, discount_percent: 10, line_total: 1350, vat_amount: 337.5 })
    expectMultipliesOut(item)
  })

  it('keeps the ex-VAT price of an invoice priced including VAT at the decimals its net needs', () => {
    // VATIncluded with no PriceExcludingVAT: 19.79 kr including 25 % is
    // 15.832 kr net, split to 15.83 kr, and 3 x 15.83 is 47.49, not 47.50.
    const [item] = fortnoxItems(
      [{ RowId: 1, Description: 'Kaffe', DeliveredQuantity: '3', Price: 19.79, Total: 59.37, TotalExcludingVAT: 47.5, VAT: 25 }],
      { VATIncluded: true },
    )

    expect(item).toMatchObject({ quantity: 3, line_total: 47.5, vat_amount: 11.88 })
    expect(item.discount_percent).toBeUndefined()
    expect(Math.abs(Number(item.unit_price) - 15.83)).toBeLessThan(0.01)
    expectMultipliesOut(item)
  })

  it('keeps a row with nothing delivered at 0 rather than one unit at full price', () => {
    const [item] = fortnoxItems([
      { RowId: 1, Description: 'Restnoterad vara', DeliveredQuantity: '0', Price: 500, PriceExcludingVAT: 500, Total: 0, TotalExcludingVAT: 0, VAT: 25 },
    ])

    expect(item).toMatchObject({ quantity: 0, unit_price: 500, line_total: 0, vat_amount: 0, line_type: 'product' })
    expectMultipliesOut(item)
  })

  it('carries a free row as a 100 % discount', () => {
    const [item] = fortnoxItems([
      { RowId: 1, Description: 'Startavgift', DeliveredQuantity: '2', Price: 250, PriceExcludingVAT: 250, Total: 0, TotalExcludingVAT: 0, VAT: 25, Discount: 100, DiscountType: 'PERCENT' },
    ])

    expect(item).toMatchObject({ quantity: 2, unit_price: 250, discount_percent: 100, line_total: 0, vat_amount: 0 })
    expectMultipliesOut(item)
  })

  it('keeps a unit price with more decimals than öre as the source states it', () => {
    const [item] = fortnoxItems([
      { RowId: 1, Description: 'Skruv', DeliveredQuantity: '4', Price: 43.825, PriceExcludingVAT: 43.825, Total: 175.3, TotalExcludingVAT: 175.3, VAT: 25 },
    ])

    expect(item).toMatchObject({ quantity: 4, unit_price: 43.825, line_total: 175.3, vat_amount: 43.83 })
    expectMultipliesOut(item)
  })

  it('fits a credit note row with its sign: quantity and total negative, price and discount positive', () => {
    const [item] = fortnoxItems(
      [{ RowId: 1, Description: 'T-shirt', DeliveredQuantity: '-14', Price: 159.2, PriceExcludingVAT: 159.2, Total: -1783.04, TotalExcludingVAT: -1783.04, VAT: 25, Discount: 20, DiscountType: 'PERCENT' }],
      { Credit: 'true', Total: -2228.8, Net: -1783.04, TotalVAT: -445.76 },
    )

    expect(item).toMatchObject({ quantity: -14, unit_price: 159.2, discount_percent: 20, line_total: -1783.04, vat_amount: -445.76 })
    expectMultipliesOut(item)
  })
})

describe('mapSalesInvoice: a Visma row', () => {
  it('carries DiscountPercentage, a fraction, as a percentage', () => {
    const [item] = vismaItems([
      { LineNumber: 1, Text: 'Konsulttid', Quantity: 3, UnitPrice: 500, DiscountPercentage: 0.1, AmountNoVat: 1350, PercentVat: 0.25 },
    ])

    expect(item).toMatchObject({ quantity: 3, unit_price: 500, discount_percent: 10, line_total: 1350, vat_amount: 337.5 })
    expectMultipliesOut(item)
  })

  it('reads a fixed-amount discount off the row net', () => {
    const [item] = vismaItems([
      { LineNumber: 1, Text: 'Konsulttid', Quantity: 3, UnitPrice: 500, IsDiscountInFixedAmount: true, DiscountFixedAmount: 150, AmountNoVat: 1350, PercentVat: 0.25 },
    ])

    expect(item).toMatchObject({ quantity: 3, unit_price: 500, discount_percent: 10, line_total: 1350, vat_amount: 337.5 })
    expectMultipliesOut(item)
  })

  it('stores the price excluding VAT when the invoice prices include VAT', () => {
    const [item] = vismaItems(
      [{ LineNumber: 1, Text: 'Städning', Quantity: 2, UnitPrice: 125, AmountNoVat: 200, PercentVat: 0.25 }],
      { IncludesVat: true },
    )

    expect(item).toMatchObject({ quantity: 2, unit_price: 100, line_total: 200, vat_amount: 50 })
    expect(item.discount_percent).toBeUndefined()
    expectMultipliesOut(item)
  })

  it('keeps a VAT-inclusive price at 12 % within an öre of its exact net and without a discount', () => {
    // 100 kr including 12 % is 89.2857 kr; at 89.29 the ten units come to
    // 892.90 beside the row's own 892.86.
    const [item] = vismaItems(
      [{ LineNumber: 1, Text: 'Middag', Quantity: 10, UnitPrice: 100, AmountNoVat: 892.86, PercentVat: 0.12 }],
      { IncludesVat: true },
    )

    expect(item).toMatchObject({ quantity: 10, line_total: 892.86, vat_amount: 107.14 })
    expect(item.discount_percent).toBeUndefined()
    expect(Math.abs(Number(item.unit_price) - 89.2857)).toBeLessThan(0.001)
    expectMultipliesOut(item)
  })

  it('carries a free row as a 100 % discount', () => {
    const [item] = vismaItems([
      { LineNumber: 1, Text: 'Provbit', Quantity: 1, UnitPrice: 300, DiscountPercentage: 1, AmountNoVat: 0, PercentVat: 0.25 },
    ])

    expect(item).toMatchObject({ quantity: 1, unit_price: 300, discount_percent: 100, line_total: 0, vat_amount: 0 })
    expectMultipliesOut(item)
  })

  it('gives a row without UnitPrice the price its net implies, and no discount', () => {
    const [item] = vismaItems([
      { LineNumber: 1, Text: 'Konsulttid', Quantity: 3, AmountNoVat: 1350, PercentVat: 0.25 },
    ])

    expect(item).toMatchObject({ quantity: 3, unit_price: 450, line_total: 1350, vat_amount: 337.5 })
    expect(item.discount_percent).toBeUndefined()
    expectMultipliesOut(item)
  })

  it('books the net excluding VAT when prices include VAT and AmountNoVat is absent', () => {
    // 3 x 125 kr including 25 % is 300 kr net and 75 kr VAT, not 375 kr net.
    const [item] = vismaItems(
      [{ LineNumber: 1, Text: 'Städning', Quantity: 3, UnitPrice: 125, PercentVat: 0.25 }],
      { IncludesVat: true },
    )

    expect(item).toMatchObject({ quantity: 3, unit_price: 100, line_total: 300, vat_amount: 75 })
    expectMultipliesOut(item)
  })

  it('keeps a foreign four-decimal unit price as stated', () => {
    const [item] = vismaItems(
      [{ LineNumber: 1, Text: 'Licens', Quantity: 10, UnitPrice: 12.3456, AmountNoVat: 123.46, PercentVat: 0 }],
      { CurrencyCode: 'EUR' },
    )

    expect(item).toMatchObject({ quantity: 10, unit_price: 12.3456, line_total: 123.46 })
    expectMultipliesOut(item)
  })
})

describe('mapSalesInvoice: a Briox row', () => {
  it('gives a row with a null price the price its net implies, and no discount', () => {
    const [item] = brioxItems([
      { id: 1, description: 'Konsulttid', quantity: 3, unit: 'h', price: null, total: 1350, vat_rate: 25 },
    ])

    expect(item).toMatchObject({ quantity: 3, unit_price: 450, line_total: 1350, vat_amount: 337.5 })
    expect(item.discount_percent).toBeUndefined()
    expectMultipliesOut(item)
  })
})
