import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/invoice-awaits-booking.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('invoice-awaits-booking', () => {
  it.each([
    "return ['sent', 'overdue'].includes(invoice.status) && !invoice.journal_entry_id",
    "const waits = !inv.journal_entry_id && ['sent', 'overdue'].includes(inv.status)",
    // The last line of the test as the invoice page wrote it.
    "    ['sent', 'overdue'].includes(invoice.status)",
    "const waits = ['overdue', 'sent'].includes(inv.status) && inv.journal_entry_id === null",
    'if (!invoice.journal_entry_id && INVOICE_BOOKABLE_STATUSES.includes(invoice.status)) {',
    '    INVOICE_BOOKABLE_STATUSES.includes(row.status) &&',
    "const waits = inv.status === 'sent' && !inv.journal_entry_id",
    "const waits = !inv.journal_entry_id && (inv.status === 'sent' || inv.status === 'overdue')",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'return invoiceAwaitsBooking(invoice)',
    // Other bookable lists: supplier invoices.
    'if (!SUPPLIER_INVOICE_BOOKABLE_STATUSES.includes(invoice.status)) {',
    'if (invoice.journal_entry_id) return',
    // Other questions of the same rows: sending, crediting.
    "return ['draft', 'sent', 'overdue'].includes(invoice.status)",
    "if (!['sent', 'paid', 'overdue'].includes(data.status)) {",
    "if (invoice.status === 'sent' && invoice.journal_entry_id) {",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
