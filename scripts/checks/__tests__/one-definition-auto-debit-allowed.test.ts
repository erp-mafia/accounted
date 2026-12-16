/**
 * The auto-debit-allowed guard catches a door deciding by hand whether
 * "dras automatiskt" may be set from the open payments, and leaves the column
 * lists, tables and other payment checks that only mention them.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/auto-debit-allowed.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('auto-debit-allowed', () => {
  it.each([
    'const canSetAutoDebit = canWrite && !lifecycle?.batch && !lifecycle?.payment_order',
    'if (patch.auto_debit && (open.batch || open.payment_order)) return refuse()',
    'if (!open?.payment_order && !open?.batch && body.auto_debit) write()',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'lifecycle != null && !lifecycle.batch && !lifecycle.payment_order && payeeView && !payeeViewError &&',
    "'id, supplier_id, status, approved_at, due_date, remaining_amount, currency, is_credit_note, auto_debit, payment_reference'",
    "if (invoice.auto_debit) return 'auto_debit'",
    'autoDebitBlock(invoice, lifecycle) === null',
    ".from('supplier_payment_batch_items').select('supplier_invoice_id, auto_debit')",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
