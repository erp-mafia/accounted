import { describe, it, expect } from 'vitest'
import { mapFortnoxToSupplierInvoice, mapFortnoxToSalesInvoice } from '../mapper'

/**
 * Guards the paid-status hardening: deriveInvoiceStatus and paymentStatus.paid
 * share one isFullyPaid() source of truth, so status === 'paid' iff
 * paymentStatus.paid (for non-cancelled / non-credit rows). An ABSENT Balance
 * must never be read as paid: on either the supplier OR the sales path.
 */

function supplierRaw(over: Record<string, unknown>): Record<string, unknown> {
  return {
    GivenNumber: '100',
    Total: 1000,
    InvoiceDate: '2026-01-10',
    DueDate: '2026-02-10',
    SupplierName: 'Leverantör AB',
    Booked: true,
    ...over,
  }
}

function salesRaw(over: Record<string, unknown>): Record<string, unknown> {
  return {
    DocumentNumber: '200',
    Total: 1000,
    InvoiceDate: '2026-01-10',
    DueDate: '2026-02-10',
    CustomerName: 'Kund AB',
    Sent: true,
    ...over,
  }
}

describe('Fortnox mapper: paid-status consistency', () => {
  it('supplier: absent Balance is NOT paid (defaults to unpaid, not 0)', () => {
    const dto = mapFortnoxToSupplierInvoice(supplierRaw({})) // no Balance key
    expect(dto.status).toBe('booked')
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(1000)
  })

  it('supplier: Balance 0 → paid and status paid', () => {
    const dto = mapFortnoxToSupplierInvoice(supplierRaw({ Balance: 0 }))
    expect(dto.status).toBe('paid')
    expect(dto.paymentStatus.paid).toBe(true)
  })

  it('supplier: positive Balance → unpaid', () => {
    const dto = mapFortnoxToSupplierInvoice(supplierRaw({ Balance: 250 }))
    expect(dto.status).toBe('booked')
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(250)
  })

  it('supplier: reads the Balance string Fortnox\'s schema types it as (crm#1114)', () => {
    // The whole register, listed on request, is mostly paid invoices: a
    // string "0.00" has to read as settled and a string remainder as open.
    const paid = mapFortnoxToSupplierInvoice(supplierRaw({ Total: '608.00', Balance: '0.00' }))
    expect(paid.status).toBe('paid')
    expect(paid.paymentStatus.paid).toBe(true)
    const open = mapFortnoxToSupplierInvoice(supplierRaw({ Total: '608.00', Balance: '608.00' }))
    expect(open.status).toBe('booked')
    expect(open.paymentStatus.paid).toBe(false)
    expect(open.paymentStatus.balance.value).toBe(608)
  })

  it('supplier: a string Total and Balance are amounts, not strings (crm#1157)', () => {
    const dto = mapFortnoxToSupplierInvoice(supplierRaw({ Total: '1415.00', Balance: '1415.00' }))
    expect(dto.legalMonetaryTotal.payableAmount.value).toBe(1415)
    expect(dto.legalMonetaryTotal.taxInclusiveAmount?.value).toBe(1415)
    expect(dto.paymentStatus.balance.value).toBe(1415)
    // Absent Balance still defaults to the parsed total.
    expect(mapFortnoxToSupplierInvoice(supplierRaw({ Total: '1415.00' })).paymentStatus.balance.value).toBe(1415)
  })

  it('supplier: FullyPaid flag with absent Balance keeps status and paid CONSISTENT', () => {
    // Previously deriveInvoiceStatus said paid while paymentStatus.paid said unpaid.
    const dto = mapFortnoxToSupplierInvoice(supplierRaw({ FullyPaid: true }))
    expect(dto.status).toBe('paid')
    expect(dto.paymentStatus.paid).toBe(true)
    // paid ⇒ no outstanding balance, even though the raw payload omits Balance
    // (previously balance fell back to the full total, contradicting paid=true).
    expect(dto.paymentStatus.balance.value).toBe(0)
  })

  it('sales: absent Balance is NOT paid (no false-paid on the sales path)', () => {
    const dto = mapFortnoxToSalesInvoice(salesRaw({})) // no Balance key
    expect(dto.status).toBe('sent')
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(1000)
  })

  it('sales: Balance 0 → paid and status paid', () => {
    const dto = mapFortnoxToSalesInvoice(salesRaw({ Balance: 0 }))
    expect(dto.status).toBe('paid')
    expect(dto.paymentStatus.paid).toBe(true)
  })

  it('sales: FullyPaid flag with absent Balance → paid with zero balance', () => {
    const dto = mapFortnoxToSalesInvoice(salesRaw({ FullyPaid: true }))
    expect(dto.status).toBe('paid')
    expect(dto.paymentStatus.paid).toBe(true)
    expect(dto.paymentStatus.balance.value).toBe(0)
  })

  // crm#1245: an invoice saved but never sent or booked in Fortnox states
  // Sent false and Booked false. It is a draft whatever its Balance reads.
  it('sales: unsent, unbooked invoice with Balance 0 is a draft, not paid', () => {
    const dto = mapFortnoxToSalesInvoice(salesRaw({ Sent: false, Booked: false, Total: 0, Balance: 0 }))
    expect(dto.status).toBe('draft')
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(0)
  })

  it('sales: unsent, unbooked invoice owes its whole total whatever Balance says', () => {
    const dto = mapFortnoxToSalesInvoice(salesRaw({ Sent: false, Booked: false, Total: 1250, Balance: 0 }))
    expect(dto.status).toBe('draft')
    expect(dto.paymentStatus.paid).toBe(false)
    expect(dto.paymentStatus.balance.value).toBe(1250)
  })

  it('sales: unsent, unbooked credit invoice stays a draft, not credited', () => {
    const dto = mapFortnoxToSalesInvoice(salesRaw({ Sent: false, Booked: false, Credit: 'true', Total: -500, Balance: -500 }))
    expect(dto.invoiceTypeCode).toBe('381')
    expect(dto.status).toBe('draft')
    expect(dto.paymentStatus.paid).toBe(false)
  })

  it('sales: a cancelled draft stays cancelled', () => {
    const dto = mapFortnoxToSalesInvoice(salesRaw({ Sent: false, Booked: false, Cancelled: true, Balance: 0 }))
    expect(dto.status).toBe('cancelled')
  })

  it('sales: only BOTH flags stated false make a draft; one issued flag keeps the balance reading', () => {
    expect(mapFortnoxToSalesInvoice(salesRaw({ Sent: false, Booked: true, Balance: 0 })).status).toBe('paid')
    expect(mapFortnoxToSalesInvoice(salesRaw({ Sent: true, Booked: false, Balance: 0 })).status).toBe('paid')
    // Absent flags say nothing: the balance decides, as before.
    expect(mapFortnoxToSalesInvoice(salesRaw({ Sent: undefined, Balance: 0 })).status).toBe('paid')
    expect(mapFortnoxToSalesInvoice(salesRaw({ Sent: false, Balance: 0 })).status).toBe('paid')
  })

  // Under kontantmetoden Fortnox books an invoice only when it is paid, and
  // one sent through Fortnox's own invoice service (NoxFinans) is not marked
  // Sent. Such an invoice states Sent false and Booked false for good, so
  // what says it went out is the payment or the service. Field shapes from
  // Fortnox's published schema: FinalPayDate is a date or null.
  describe('sales: issued without Sent or Booked', () => {
    const unflagged = (over: Record<string, unknown>) =>
      mapFortnoxToSalesInvoice(salesRaw({ Sent: false, Booked: false, NoxFinans: false, FinalPayDate: null, ...over }))

    it('an invoice with a final payment date is paid, not a draft', () => {
      const dto = unflagged({ Balance: 0, FinalPayDate: '2026-01-27' })
      expect(dto.status).toBe('paid')
      expect(dto.paymentStatus).toMatchObject({ paid: true, balance: { value: 0 } })
    })

    it('a credit invoice with a final payment date is credited, not a draft', () => {
      const dto = unflagged({ Credit: 'true', Total: -1000, Balance: 0, FinalPayDate: '2026-01-27' })
      expect(dto.invoiceTypeCode).toBe('381')
      expect(dto.status).toBe('credited')
    })

    it('an unpaid invoice in the invoice service is sent and owes its total', () => {
      const dto = unflagged({ Balance: 1000, NoxFinans: true })
      expect(dto.status).toBe('sent')
      expect(dto.paymentStatus).toMatchObject({ paid: false, balance: { value: 1000 } })
    })

    it('a part-paid invoice is sent and owes what is left', () => {
      const dto = unflagged({ Balance: 262, TotalToPay: 1000 })
      expect(dto.status).toBe('sent')
      expect(dto.paymentStatus).toMatchObject({ paid: false, balance: { value: 262 } })
    })

    it('an unpaid invoice nothing says went out stays a draft', () => {
      // As Fortnox states a saved, never issued invoice: the balance is the total.
      expect(unflagged({ Balance: 1000, TotalToPay: 1000 }).status).toBe('draft')
      expect(unflagged({ Credit: 'true', Total: -1000, Balance: -1000, TotalToPay: -1000 }).status).toBe('draft')
      expect(unflagged({ Total: 0, Balance: 0, TotalToPay: 0 }).status).toBe('draft')
    })

    it('a payment date beside an open balance, or a rounding of the amount to pay, issues nothing', () => {
      expect(unflagged({ Balance: 1000, TotalToPay: 1000, FinalPayDate: '2026-01-27' }).status).toBe('draft')
      expect(unflagged({ Balance: 999.6, TotalToPay: 1000 }).status).toBe('draft')
      expect(unflagged({ Balance: 999, TotalToPay: 1000 }).status).toBe('sent')
    })

    it('a lower balance is a part payment only on an ordinary invoice in kronor that states the amount to pay', () => {
      expect(unflagged({ Balance: 700 }).status).toBe('draft')
      expect(unflagged({ HouseWork: true, TotalToPay: 700, Balance: 700 }).status).toBe('draft')
      expect(unflagged({ HouseWork: true, TotalToPay: 1000, Balance: 700 }).status).toBe('draft')
      expect(unflagged({ Currency: 'EUR', TotalToPay: 11000, Balance: 1000 }).status).toBe('draft')
    })

    it('a cancelled one stays cancelled', () => {
      expect(unflagged({ Cancelled: true, Balance: 0, NoxFinans: true }).status).toBe('cancelled')
    })
  })

  it('supplier: no Sent flag on the supplier forms, so Booked false alone changes nothing', () => {
    const dto = mapFortnoxToSupplierInvoice(supplierRaw({ Booked: false, Balance: 0 }))
    expect(dto.status).toBe('paid')
    expect(dto.paymentStatus.paid).toBe(true)
  })

  it('status === paid iff paymentStatus.paid across a matrix (both paths)', () => {
    const balances = [undefined, 0, 0.004, 250, 1000]
    const flags = [undefined, true]
    for (const Balance of balances) {
      for (const FullyPaid of flags) {
        const over: Record<string, unknown> = { FullyPaid }
        if (Balance !== undefined) over.Balance = Balance
        for (const dto of [
          mapFortnoxToSupplierInvoice(supplierRaw(over)),
          mapFortnoxToSalesInvoice(salesRaw(over)),
        ]) {
          expect(
            dto.status === 'paid',
            `Balance=${Balance} FullyPaid=${FullyPaid}`,
          ).toBe(dto.paymentStatus.paid)
          // Invariant: paid ⇒ balance zeroed (never "fully paid yet full balance").
          if (dto.paymentStatus.paid) {
            expect(
              dto.paymentStatus.balance.value,
              `Balance=${Balance} FullyPaid=${FullyPaid}`,
            ).toBe(0)
          }
        }
      }
    }
  })
})
