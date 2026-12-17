import { describe, it, expect } from 'vitest'
import { mapVismaToSalesInvoice, mapVismaToSupplierInvoice } from '../mapper'

/**
 * Guards the paid/credit-note derivation against the fields eAccounting
 * actually populates (support case 2026-08-08):
 *
 *  - The /supplierinvoices LIST payload omits RemainingAmount. Reading the
 *    absence as 0 imported all 290 supplier invoices as fully paid, including
 *    the two that were open in the source system. SupplierInvoiceApi's
 *    PaymentStatus enum (Unpaid=3 ... Paid=6 ... PaidInBank=9) is the reliable
 *    signal and must win over a missing amount.
 *  - Credit invoices carry a negative TotalAmount, so the old
 *    `remaining === 0 && total > 0` check could never mark them settled: they
 *    fell through to 'draft' and surfaced on the dashboard as overdue unsent
 *    invoices. IsCreditInvoice must map to invoiceTypeCode '381'.
 */

function supplierRaw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    Id: 'b1',
    InvoiceNumber: '903127919426',
    InvoiceDate: '2026-07-31',
    DueDate: '2026-08-30',
    CurrencyCode: 'SEK',
    TotalAmount: 1250,
    SupplierName: 'PostNord Sverige AB',
    Rows: [],
    ...over,
  }
}

function salesRaw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    Id: 's1',
    InvoiceNumber: '10060',
    InvoiceDate: '2026-07-24',
    DueDate: '2026-08-10',
    CurrencyCode: 'SEK',
    TotalAmount: 75000,
    InvoiceCustomerName: 'Kund AB',
    Rows: [],
    ...over,
  }
}

describe('mapVismaToSupplierInvoice payment status', () => {
  it('PaymentStatus Unpaid (3) with RemainingAmount ABSENT stays an open payable', () => {
    const dto = mapVismaToSupplierInvoice(supplierRaw({ PaymentStatus: 3 }))
    expect(dto.paymentStatus.paid).toBe(false)
    // Open balance falls back to the total, never to a settled-looking 0.
    expect(dto.paymentStatus.balance.value).toBe(1250)
    expect(dto.status).toBe('booked')
  })

  it('PaymentStatus Paid (6) is settled even without RemainingAmount', () => {
    const dto = mapVismaToSupplierInvoice(supplierRaw({ PaymentStatus: 6, PaymentDate: '2026-08-02' }))
    expect(dto.paymentStatus.paid).toBe(true)
    expect(dto.paymentStatus.balance.value).toBe(0)
    expect(dto.paymentStatus.lastPaymentDate).toBe('2026-08-02')
    expect(dto.status).toBe('paid')
  })

  it('PaymentStatus PaidInBank (9) is settled', () => {
    const dto = mapVismaToSupplierInvoice(supplierRaw({ PaymentStatus: 9 }))
    expect(dto.paymentStatus.paid).toBe(true)
  })

  it('bank in-flight states (SentToBank=15, ReceivedByBank=16) are NOT settled', () => {
    for (const ps of [8, 10, 11, 15, 16, 17]) {
      const dto = mapVismaToSupplierInvoice(supplierRaw({ PaymentStatus: ps }))
      expect(dto.paymentStatus.paid).toBe(false)
    }
  })

  it('PaymentStatus OverDue (7) maps to overdue', () => {
    const dto = mapVismaToSupplierInvoice(supplierRaw({ PaymentStatus: 7 }))
    expect(dto.status).toBe('overdue')
    expect(dto.paymentStatus.paid).toBe(false)
  })

  it('PaymentStatus Unpaid (3) with a PRESENT RemainingAmount of 0 stays open at the full total', () => {
    // One company (2026-09-10): every invoice Visma reported as unpaid
    // landed as paid because a present zero was read as the open balance.
    const dto = mapVismaToSupplierInvoice(supplierRaw({ PaymentStatus: 3, RemainingAmount: 0 }))
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(1250)
    expect(dto.paymentStatus.source).toBe('enum')
    expect(dto.status).toBe('booked')
  })

  it('PaymentStatus OverDue (7) with RemainingAmountInvoiceCurrency 0 is overdue at the full total', () => {
    const dto = mapVismaToSupplierInvoice(supplierRaw({ PaymentStatus: 7, RemainingAmountInvoiceCurrency: 0 }))
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(1250)
    expect(dto.status).toBe('overdue')
  })

  it('PaymentStatus Paid (6) with RemainingAmount 0 is settled', () => {
    const dto = mapVismaToSupplierInvoice(supplierRaw({ PaymentStatus: 6, RemainingAmount: 0 }))
    expect(dto.paymentStatus.paid).toBe(true)
    expect(dto.paymentStatus.balance.value).toBe(0)
    expect(dto.status).toBe('paid')
  })

  it('labels a balance-derived paid flag as such when the enum is absent', () => {
    expect(mapVismaToSupplierInvoice(supplierRaw({ RemainingAmount: 0 })).paymentStatus.source).toBe('balance')
    expect(mapVismaToSupplierInvoice(supplierRaw()).paymentStatus.source).toBe('balance')
  })

  it('partial payment with RemainingAmount present keeps the real balance', () => {
    const dto = mapVismaToSupplierInvoice(supplierRaw({ PaymentStatus: 5, RemainingAmount: 250 }))
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(250)
  })

  it('falls back to RemainingAmount === 0 when the PaymentStatus enum is absent', () => {
    const dto = mapVismaToSupplierInvoice(supplierRaw({ RemainingAmount: 0 }))
    expect(dto.paymentStatus.paid).toBe(true)
    const open = mapVismaToSupplierInvoice(supplierRaw({ RemainingAmount: 1250 }))
    expect(open.paymentStatus.paid).toBe(false)
  })

  it('both enum and amount absent: open, not silently paid', () => {
    const dto = mapVismaToSupplierInvoice(supplierRaw())
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(1250)
  })

  it('IsCreditInvoice sets invoiceTypeCode 381 and status credited', () => {
    const dto = mapVismaToSupplierInvoice(supplierRaw({ IsCreditInvoice: true, TotalAmount: -500 }))
    expect(dto.invoiceTypeCode).toBe('381')
    expect(dto.status).toBe('credited')
  })

  it('Status Draft (0) maps to draft, Deleted (2) to cancelled', () => {
    expect(mapVismaToSupplierInvoice(supplierRaw({ Status: 0, PaymentStatus: 3 })).status).toBe('draft')
    expect(mapVismaToSupplierInvoice(supplierRaw({ Status: 2, PaymentStatus: 3 })).status).toBe('cancelled')
  })
})

describe('mapVismaToSalesInvoice payment status', () => {
  it('PaymentStatus Paid (0) is settled even without RemainingAmount', () => {
    const dto = mapVismaToSalesInvoice(salesRaw({ PaymentStatus: 0, PaymentDate: '2026-08-01' }))
    expect(dto.paymentStatus.paid).toBe(true)
    expect(dto.paymentStatus.balance.value).toBe(0)
    expect(dto.paymentStatus.lastPaymentDate).toBe('2026-08-01')
    expect(dto.status).toBe('paid')
  })

  it('PaymentStatus Unpaid (1) with RemainingAmount absent stays open at full total', () => {
    const dto = mapVismaToSalesInvoice(salesRaw({ PaymentStatus: 1, IsBooked: true }))
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(75000)
    expect(dto.status).toBe('booked')
  })

  it('PaymentStatus Unpaid (1) with a PRESENT RemainingAmount of 0 stays open at the full total', () => {
    const dto = mapVismaToSalesInvoice(salesRaw({ PaymentStatus: 1, RemainingAmount: 0, IsBooked: true }))
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(75000)
    expect(dto.paymentStatus.source).toBe('enum')
    expect(dto.status).toBe('booked')
  })

  it('PaymentStatus Overdue (2) maps to overdue', () => {
    const dto = mapVismaToSalesInvoice(salesRaw({ PaymentStatus: 2, RemainingAmount: 75000 }))
    expect(dto.status).toBe('overdue')
    expect(dto.paymentStatus.paid).toBe(false)
  })

  it('legacy fallback: RemainingAmount 0 with positive total is paid when enum absent', () => {
    const dto = mapVismaToSalesInvoice(salesRaw({ RemainingAmount: 0 }))
    expect(dto.paymentStatus.paid).toBe(true)
    expect(dto.status).toBe('paid')
  })

  it('credit invoice (negative total) becomes a settled credit note, never a draft', () => {
    const dto = mapVismaToSalesInvoice(salesRaw({
      IsCreditInvoice: true,
      TotalAmount: -2495,
      RemainingAmount: 0,
    }))
    expect(dto.invoiceTypeCode).toBe('381')
    expect(dto.status).toBe('credited')
    expect(dto.paymentStatus.paid).toBe(true)
  })

  it('a credit invoice states what is still open of it, from its own RemainingAmount', () => {
    // Either sign: eAccounting can state the remaining on either side of zero.
    for (const RemainingAmount of [-4500, 4500]) {
      const dto = mapVismaToSalesInvoice(salesRaw({ IsCreditInvoice: true, TotalAmount: -8000, RemainingAmount, PaymentStatus: 1 }))
      expect(dto.invoiceTypeCode).toBe('381')
      expect(dto.creditOpenAmount).toBe(4500)
    }
  })

  it('a credit invoice that states nothing usable carries no open amount', () => {
    const cases = [
      {},
      { RemainingAmount: 0 },
      { RemainingAmount: 0, PaymentStatus: 1 },
      { RemainingAmount: -8000, PaymentStatus: 0 },
      { RemainingAmount: -8000.01, PaymentStatus: 1 },
    ]
    for (const over of cases) {
      // salesRaw states no RemainingAmount of its own.
      const dto = mapVismaToSalesInvoice(salesRaw({ IsCreditInvoice: true, TotalAmount: -8000, ...over }))
      expect(dto.creditOpenAmount, JSON.stringify(over)).toBeUndefined()
    }
  })

  it('a foreign credit invoice states its open amount in the invoice currency', () => {
    const dto = mapVismaToSalesInvoice(salesRaw({
      IsCreditInvoice: true, CurrencyCode: 'EUR', TotalAmount: -11000, TotalAmountInvoiceCurrency: -1000,
      RemainingAmount: -5500, RemainingAmountInvoiceCurrency: -500, PaymentStatus: 1,
    }))
    expect(dto.creditOpenAmount).toBe(500)
  })

  it('an ordinary invoice never carries an open credit', () => {
    expect(mapVismaToSalesInvoice(salesRaw({ RemainingAmount: 75000, PaymentStatus: 1 }))).not.toHaveProperty('creditOpenAmount')
  })

  it('unbooked unpaid invoice still derives sent from SendType', () => {
    const dto = mapVismaToSalesInvoice(salesRaw({ PaymentStatus: 1, SendType: 1 }))
    expect(dto.status).toBe('sent')
  })

  it('an unpaid invoice with no send or booking flag is sent, never a draft', () => {
    // /customerinvoices lists issued invoices only; Visma keeps drafts under
    // /customerinvoicedrafts. A draft here imported with its booking voucher
    // linked, and Skicka then booked the sale a second time.
    expect(mapVismaToSalesInvoice(salesRaw({ PaymentStatus: 1 })).status).toBe('sent')
    expect(mapVismaToSalesInvoice(salesRaw()).status).toBe('sent')
    expect(mapVismaToSalesInvoice(salesRaw({ IsSent: false, RemainingAmount: 75000 })).status).toBe('sent')
  })
})
