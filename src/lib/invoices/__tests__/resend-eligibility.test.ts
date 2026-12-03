import { describe, expect, it } from 'vitest'
import { isFreshCopyEligible, isInvoiceResendEligible } from '@/lib/invoices/resend-eligibility'
import { makeInvoice } from '@/tests/helpers'

describe('isInvoiceResendEligible', () => {
  it.each(['sent', 'overdue'] as const)('accepts an unpaid faktura in status %s', (status) => {
    expect(isInvoiceResendEligible(makeInvoice({ status }))).toBe(true)
  })

  // Paid and partly paid: the copy repeats the amount to pay and would invite
  // a second payment. Credited and cancelled are no longer payment requests.
  it.each(['draft', 'paid', 'partially_paid', 'credited', 'cancelled'] as const)(
    'refuses status %s',
    (status) => {
      expect(isInvoiceResendEligible(makeInvoice({ status }))).toBe(false)
    },
  )

  it('accepts a sent kreditfaktura', () => {
    expect(
      isInvoiceResendEligible(makeInvoice({ status: 'sent', credited_invoice_id: 'orig' })),
    ).toBe(true)
  })

  it.each(['quote', 'proforma', 'delivery_note'] as const)('refuses document type %s', (document_type) => {
    expect(isInvoiceResendEligible(makeInvoice({ status: 'sent', document_type }))).toBe(false)
  })

  it('treats a missing document_type as a regular invoice', () => {
    expect(isInvoiceResendEligible({ status: 'sent', document_type: null })).toBe(true)
  })
})

describe('isFreshCopyEligible', () => {
  // Marked sent by hand in November, after the delivery history began.
  const handMarked = (overrides: Parameters<typeof makeInvoice>[0] = {}) =>
    makeInvoice({ status: 'sent', invoice_number: 'F-1042', created_at: '2026-11-02T09:00:00.000Z', ...overrides })
  const LINES = [{ id: 'line-1' }]
  const MARKED = [{ status: 'marked_sent' }]

  it.each(['sent', 'overdue'] as const)('accepts an unpaid faktura in status %s that was marked sent by hand', (status) => {
    expect(isFreshCopyEligible(handMarked({ status }), LINES, MARKED)).toBe(true)
  })

  it.each(['draft', 'paid', 'partially_paid', 'credited', 'cancelled'] as const)('refuses status %s', (status) => {
    expect(isFreshCopyEligible(handMarked({ status }), LINES, MARKED)).toBe(false)
  })

  it('refuses a kreditfaktura, linked or only below zero', () => {
    expect(isFreshCopyEligible(handMarked({ credited_invoice_id: 'orig' }), LINES, MARKED)).toBe(false)
    expect(isFreshCopyEligible(handMarked({ total: -500 }), LINES, MARKED)).toBe(false)
  })

  it.each(['quote', 'proforma', 'delivery_note'] as const)('refuses document type %s', (document_type) => {
    expect(isFreshCopyEligible(handMarked({ document_type }), LINES, MARKED)).toBe(false)
  })

  // No render of its own is the invoice: the counterparty's document, the
  // previous system's, or a header without rows.
  it('refuses a self-billed invoice, one registered from the books and one without rows', () => {
    expect(isFreshCopyEligible(handMarked({ is_self_billed: true }), LINES, MARKED)).toBe(false)
    expect(isFreshCopyEligible(handMarked({ journal_entry_id: 'je-1' }), [], MARKED)).toBe(false)
    expect(isFreshCopyEligible(handMarked(), [], MARKED)).toBe(false)
    // Rows not read: not judged, so no copy.
    expect(isFreshCopyEligible(handMarked(), undefined, MARKED)).toBe(false)
  })

  it('refuses an invoice without a number', () => {
    expect(isFreshCopyEligible(handMarked({ invoice_number: null as unknown as string }), LINES, MARKED)).toBe(false)
    expect(isFreshCopyEligible(handMarked({ invoice_number: ' ' }), LINES, MARKED)).toBe(false)
  })

  it('refuses an invoice created before the delivery history began: it may have been emailed without a row', () => {
    expect(isFreshCopyEligible(handMarked({ created_at: '2026-07-01T09:00:00.000Z' }), LINES, MARKED)).toBe(false)
    expect(isFreshCopyEligible(handMarked({ created_at: 'not a time' }), LINES, MARKED)).toBe(false)
  })

  it('needs a manual mark, and refuses when an email went out or may have', () => {
    expect(isFreshCopyEligible(handMarked(), LINES, [])).toBe(false)
    expect(isFreshCopyEligible(handMarked(), LINES, [{ status: 'pending' }, ...MARKED])).toBe(false)
    expect(isFreshCopyEligible(handMarked(), LINES, [{ status: 'sent' }, ...MARKED])).toBe(false)
    // A failed email sent nothing.
    expect(isFreshCopyEligible(handMarked(), LINES, [{ status: 'failed' }, ...MARKED])).toBe(true)
  })
})
