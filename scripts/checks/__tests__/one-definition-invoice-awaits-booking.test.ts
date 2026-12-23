import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/invoice-awaits-booking.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('invoice-awaits-booking', () => {
  it.each([
    "return ['sent', 'overdue'].includes(invoice.status) && !invoice.journal_entry_id",
    "const waits = !inv.journal_entry_id && ['sent', 'overdue'].includes(inv.status)",
    'if (!invoice.journal_entry_id && INVOICE_BOOKABLE_STATUSES.includes(invoice.status)) {',
    'const open = INVOICE_BOOKABLE_STATUSES.includes(row.status) && !row.journal_entry_id',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'return invoiceAwaitsBooking(invoice)',
    // The booking service refuses by status alone, after it looked for a verifikat.
    'if (!standing.entry && !INVOICE_BOOKABLE_STATUSES.includes(invoice.status)) {',
    // Other bookable lists: supplier invoices.
    'if (!SUPPLIER_INVOICE_BOOKABLE_STATUSES.includes(invoice.status)) {',
    'if (invoice.journal_entry_id) return',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
