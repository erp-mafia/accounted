/**
 * The guard of the supplier invoice payment state catches the shapes the
 * surfaces showed it with by hand, and leaves the shared answer alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/supplier-invoice-payment-state.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('supplier-invoice-payment-state', () => {
  it.each([
    'const statusDisplay = supplierInvoiceStatusDisplay(inv.status, { attests })',
    "{t('auto_debit_badge', { date: formatDate(inv.due_date) })}",
    '{tInvoices(OPEN_PAYMENT_MARKER_LABEL_KEYS[openPayment])}',
    "bank_payment_unsigned: 'bank_payment_unsigned_chip',",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const state = supplierInvoicePaymentState(inv, { today, proof })',
    '<PaymentStateLabel state={state} status={inv.status} />',
    'const openPayment = openPaymentMarker(inv)',
    'const statusDisplay = invoiceStatusDisplay(effectiveInvoiceStatus(invoice as OpenInvoice))',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
