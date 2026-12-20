/**
 * The order confirmation as a document: what the customer reads is what the
 * invoice from the same order will say, and it never asks for a payment.
 */
import { describe, expect, it } from 'vitest'
import { orderConfirmationDocument as documentFor } from '../order-confirmation'
import { customerVatChanged } from '../customer-vat'
import { makeOrderCustomer, makeSalesOrder, makeSalesOrderItem } from './fixtures'
import { makeCompanySettings } from '@/tests/helpers'
import {
  EXPORT_SERVICES_NOTICE_SV,
  resolveInvoiceVatRules,
  SMALL_BUSINESS_EXEMPTION_NOTICE_SV,
} from '@/lib/invoices/vat-rules'
import type { CompanySettings, Customer, SalesOrder } from '@/types'

const company = makeCompanySettings({ vat_registered: true })

/** The document under the customer's own treatment; an order that states its own is in sales-order-vat-boxes. */
function orderConfirmationDocument(order: SalesOrder, customer: Customer, settings: CompanySettings) {
  const vat = resolveInvoiceVatRules(customer)
  if (!vat.ok) throw new Error(vat.code)
  return documentFor(order, customer, settings, vat.rules)
}

describe('orderConfirmationDocument', () => {
  it('carries the order as it stands: number, dates, references and exact totals', () => {
    const order = makeSalesOrder({
      status: 'confirmed',
      items: [makeSalesOrderItem({ quantity: 1, unit_price: 1000.4, line_total: 1000.4 })],
      requested_delivery_date: '2026-09-20',
      your_reference: 'Anna',
      our_reference: 'Bo',
      invoice_marking: 'PO-4711',
      subtotal: 1000.4,
      vat_amount: 250.1,
      total: 1250.5,
    })
    const { invoice, items } = orderConfirmationDocument(order, makeOrderCustomer(), company)
    expect(invoice).toMatchObject({
      document_type: 'order_confirmation',
      invoice_number: 'OR-1',
      invoice_date: '2026-09-01',
      delivery_date: '2026-09-20',
      your_reference: 'Anna',
      our_reference: 'Bo',
      invoice_marking: 'PO-4711',
      subtotal: 1000.4,
      vat_amount: 250.1,
      total: 1250.5,
      vat_rate: 25,
      reverse_charge_text: null,
      // Öresavrundning belongs to the invoice: the order page shows the exact sum.
      ore_rounding: false,
    })
    expect(items).toEqual([expect.objectContaining({ line_total: 1000.4, vat_rate: 25, vat_amount: 250.1 })])
  })

  it('states the totals of the rows it prints when the order header was left behind by a failed edit', () => {
    // The header was saved with a new price, the line update after it failed.
    const order = makeSalesOrder({
      items: [
        makeSalesOrderItem({ id: 'a', quantity: 1, unit_price: 100, vat_rate: 25, line_total: 100 }),
        makeSalesOrderItem({ id: 'b', quantity: 1, unit_price: 50.5, vat_rate: 12, line_total: 50.5 }),
      ],
      subtotal: 300,
      vat_amount: 75,
      total: 375,
    })
    const { invoice } = orderConfirmationDocument(order, makeOrderCustomer(), company)
    // 100 + 50,50 net; 25,00 + 6,06 VAT; the same sums the invoice from these rows makes.
    expect(invoice).toMatchObject({ subtotal: 150.5, vat_amount: 31.06, total: 181.56 })
  })

  it('never carries the order\'s notes: nothing says they reach the customer', () => {
    const order = makeSalesOrder({ notes: 'Ring innan, kunden är sur' })
    expect(orderConfirmationDocument(order, makeOrderCustomer(), company).invoice.notes).toBeNull()
  })

  it('has no one rate when the lines differ, and gives a text row no amounts', () => {
    const order = makeSalesOrder({
      items: [
        makeSalesOrderItem({ id: 'a', vat_rate: 25, line_total: 100 }),
        makeSalesOrderItem({ id: 'b', vat_rate: 6, line_total: 100 }),
        makeSalesOrderItem({ id: 'c', line_type: 'text', description: 'Etapp 2', vat_rate: 0, line_total: 0, quantity: 0 }),
      ],
    })
    const { invoice, items } = orderConfirmationDocument(order, makeOrderCustomer(), company)
    expect(invoice.vat_rate).toBeNull()
    expect(items.map((item) => item.vat_amount)).toEqual([25, 6, 0])
  })

  it('charges no VAT for a seller that is not VAT-registered, as its invoice will not', () => {
    const { invoice, items } = orderConfirmationDocument(
      makeSalesOrder(),
      makeOrderCustomer(),
      makeCompanySettings({ vat_registered: false, vat_small_business_exemption: true }),
    )
    expect(invoice).toMatchObject({ subtotal: 1000, vat_amount: 0, total: 1000, vat_rate: 0, vat_treatment: 'exempt' })
    expect(invoice.reverse_charge_text).toBe(SMALL_BUSINESS_EXEMPTION_NOTICE_SV)
    expect(items[0]).toMatchObject({ vat_rate: 0, vat_amount: 0 })
  })

  it('states why a foreign business is charged no VAT', () => {
    const customer = makeOrderCustomer({ customer_type: 'non_eu_business', country: 'US' })
    const order = makeSalesOrder({ items: [makeSalesOrderItem({ vat_rate: 0 })], vat_amount: 0, total: 1000 })
    const { invoice } = orderConfirmationDocument(order, customer, company)
    expect(invoice.vat_treatment).toBe('export')
    expect(invoice.reverse_charge_text).toBe(EXPORT_SERVICES_NOTICE_SV)
  })
})

describe('customerVatChanged', () => {
  const customer = makeOrderCustomer({ customer_type: 'eu_business', vat_number_validated: true })

  it('passes an order priced under the customer\'s facts as they are, and an order from before the snapshot', () => {
    expect(customerVatChanged({ customer_type_snapshot: 'eu_business', customer_vat_validated_snapshot: true }, customer)).toBeNull()
    expect(customerVatChanged({ customer_type_snapshot: null, customer_vat_validated_snapshot: null }, customer)).toBeNull()
  })

  it('refuses one priced before the VAT number was validated, with both sides in the details', () => {
    expect(customerVatChanged({ customer_type_snapshot: 'eu_business', customer_vat_validated_snapshot: null }, customer)).toEqual({
      ok: false,
      code: 'SALES_ORDER_CUSTOMER_VAT_CHANGED',
      details: {
        snapshot: { customer_type: 'eu_business', vat_number_validated: false },
        current: { customer_type: 'eu_business', vat_number_validated: true },
      },
    })
  })
})
