/**
 * The unattended link of an open supplier invoice to a verifikat already in
 * the ledger, when a person has dismissed that invoice for the bank row the
 * verifikat books: the dismissal says the row's money did not pay it. The
 * matcher and the link RPC have suites of their own; every read here is the
 * code's own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'

vi.mock('../supplier-voucher-matching', () => ({
  findMatchingVouchersForSupplierInvoice: vi.fn(),
  linkSupplierInvoiceToVoucher: vi.fn(),
}))

import { findMatchingVouchersForSupplierInvoice, linkSupplierInvoiceToVoucher } from '../supplier-voucher-matching'
import { reconcileSupplierInvoiceVouchers } from '../bulk-reconcile-supplier-vouchers'

const COMPANY = 'company-1'
const find = vi.mocked(findMatchingVouchersForSupplierInvoice)
const link = vi.mocked(linkSupplierInvoiceToVoucher)

const invoice = (id: string) => ({
  id,
  company_id: COMPANY,
  supplier_invoice_number: `F-${id}`,
  status: 'overdue',
  currency: 'SEK',
  total: 1000,
  paid_amount: 0,
  remaining_amount: 1000,
  due_date: '2026-02-01',
  is_credit_note: false,
  supplier: { id: 's-1', name: 'Leverantör AB' },
})
const candidate = (entryId: string) => ({
  journal_entry_id: entryId,
  entry_date: '2026-02-01',
  description: 'Levbet Leverantör AB',
  ap_debit_amount: 1000,
  confidence: 0.95,
  match_reason: 'test',
})
const dismissed = (transactionId: string, invoiceId: string, companyId = COMPANY) => ({
  id: `log-${transactionId}-${invoiceId}`,
  company_id: companyId,
  transaction_id: transactionId,
  supplier_invoice_id: invoiceId,
  action: 'suggestion_cleared',
  previous_state: { potential_supplier_invoice_id: invoiceId },
})
const heldByPointer = { transactions: [{ id: 'tx-1', company_id: COMPANY, journal_entry_id: 'je-1' }] }
const heldBySplit = {
  transactions: [{ id: 'tx-1', company_id: COMPANY, journal_entry_id: null }],
  transaction_voucher_links: [{ id: 'link-1', company_id: COMPANY, transaction_id: 'tx-1', journal_entry_id: 'je-1' }],
}

const run = (supabase: unknown, options: { dryRun?: boolean; invoiceIds?: string[]; keepDismissed?: boolean } = {}) =>
  reconcileSupplierInvoiceVouchers({ supabase: supabase as never, companyId: COMPANY, userId: 'user-1', ...options })
const books = (tables: Record<string, Record<string, unknown>[]>) =>
  createRowsMockSupabase({
    supplier_invoices: [invoice('si-1')],
    supplier_invoice_payments: [],
    transactions: [],
    transaction_voucher_links: [],
    payment_match_log: [],
    ...tables,
  }).supabase

describe('reconcileSupplierInvoiceVouchers: a verifikat the dismissed bank row holds', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    find.mockResolvedValue([candidate('je-1')] as never)
    link.mockResolvedValue({ ok: true, result: { paymentAmount: 1000, invoiceStatus: 'paid' } } as never)
  })

  it.each([
    ['its own pointer', heldByPointer, {}],
    ['a voucher link', heldBySplit, {}],
    ['its own pointer, in a dry run', heldByPointer, { dryRun: true }],
  ])('is left to a person when the row holds it through %s', async (_how, held, options) => {
    const result = await run(books({ ...held, payment_match_log: [dismissed('tx-1', 'si-1')] }), options)

    expect(link).not.toHaveBeenCalled()
    expect(result).toMatchObject({ autoLinked: 0, ambiguous: 1, links: [] })
    expect(result.review).toMatchObject([
      { supplier_invoice_id: 'si-1', reason: 'dismissed_for_bank_row', candidates: [{ journal_entry_id: 'je-1' }] },
    ])
  })

  it.each([
    ['nothing was dismissed', heldByPointer, []],
    ['the row was dismissed for another invoice', heldByPointer, [dismissed('tx-1', 'si-other')]],
    ['another row was dismissed for the invoice', heldByPointer, [dismissed('tx-2', 'si-1')]],
    ['the dismissal names another company', heldByPointer, [dismissed('tx-1', 'si-1', 'company-2')]],
    ['no bank row holds the verifikat', {}, [dismissed('tx-1', 'si-1')]],
  ])('links as before when %s', async (_case, held, log) => {
    const result = await run(books({ ...held, payment_match_log: log }))

    expect(result).toMatchObject({ autoLinked: 1, review: [] })
    expect(link).toHaveBeenCalledWith(expect.anything(), 'user-1', COMPANY, expect.objectContaining({ supplierInvoiceId: 'si-1', journalEntryId: 'je-1' }))
  })

  it('stays in the plan of a provider migration, which asks about the dismissal when it settles', async () => {
    const result = await run(books({ ...heldByPointer, payment_match_log: [dismissed('tx-1', 'si-1')] }), {
      dryRun: true,
      invoiceIds: ['si-1'],
      keepDismissed: true,
    })

    expect(result).toMatchObject({ links: [{ supplier_invoice_id: 'si-1', journal_entry_id: 'je-1' }], review: [] })
  })

  it('breaks no tie: another invoice that fits the verifikat as well still goes to review', async () => {
    const result = await run(
      books({ ...heldByPointer, supplier_invoices: [invoice('si-1'), invoice('si-2')], payment_match_log: [dismissed('tx-1', 'si-1')] }),
    )

    expect(link).not.toHaveBeenCalled()
    expect(result.review.map((r) => [r.supplier_invoice_id, r.reason])).toEqual([
      ['si-1', 'voucher_contested'],
      ['si-2', 'voucher_contested'],
    ])
  })

  it.each(['transactions', 'transaction_voucher_links', 'payment_match_log'])('links nothing when %s cannot be read', async (table) => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: [invoice('si-1')] },
      supplier_invoice_payments: { data: [] },
      transactions: { data: [{ id: 'tx-1', journal_entry_id: 'je-1' }] },
      transaction_voucher_links: { data: [] },
      payment_match_log: { data: [] },
      [table]: { data: null, error: { message: 'statement timeout', code: '57014' } },
    })

    await expect(run(supabase)).rejects.toMatchObject({ message: 'statement timeout' })
    expect(link).not.toHaveBeenCalled()
  })
})
