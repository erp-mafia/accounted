/**
 * Approving several proposals at once (bulk/bulk-model.ts): the rules Att
 * godkänna and the Inkorg's Godkänn share, so both lists take the same
 * proposals, run them in the same order and say the same things after.
 */
import { describe, expect, it } from 'vitest'
import type { PendingOperation } from '@/types'
import { REGISTER_BOOKED_INVOICE_MODE } from '@/lib/invoices/register-booked-invoice-mode'
import type { BulkCommitItemResult } from '@/lib/pending-operations/bulk-commit-run'
import {
  acknowledgedGroupsOf,
  bulkActionKey,
  bulkActionLabel,
  bulkCommitOrder,
  bulkKeyOf,
  bulkOutcome,
  bulkRejectToast,
  countByActionKey,
  isBulkSelectable,
} from '../bulk/bulk-model'

const op = (id: string, extra: Partial<PendingOperation> = {}): PendingOperation =>
  ({
    id,
    user_id: 'u',
    company_id: 'c',
    operation_type: 'create_customer',
    status: 'pending',
    title: id,
    params: {},
    preview_data: { name: 'Kund AB' },
    result_data: null,
    actor_type: 'api_key',
    actor_id: null,
    actor_label: null,
    risk_level: 'low',
    agent_metadata: null,
    rejection_category: null,
    rejection_reason: null,
    created_at: '2026-12-20T10:00:00.000000Z',
    resolved_at: null,
    updated_at: '2026-12-20T10:00:00.000000Z',
    ...extra,
  }) as PendingOperation

/** What a complete booking of a bank transaction shows. */
const BOOKING = { debit_account: '5410', credit_account: '1930' }

/** A samlingsverifikat one acknowledgment covers (shared-acknowledgment.ts). */
const sharedGroupOp = (id: string) =>
  op(id, { operation_type: 'bulk_book_transactions', risk_level: 'high', params: {}, preview_data: {} })

/** The key and its values, so a test reads which sentence was asked for. */
const t = (key: string, values?: Record<string, string | number>) => (values ? `${key}${JSON.stringify(values)}` : key)

describe('isBulkSelectable', () => {
  it('takes a waiting proposal in an open period', () => {
    expect(isBulkSelectable(op('a'))).toBe(true)
    expect(isBulkSelectable(op('a', { preview_data: { name: 'Kund AB', period_status: { status: 'open' } } }))).toBe(true)
  })

  it('leaves out one that no longer waits, lacks a required field, or sits in a locked or closed period', () => {
    expect(isBulkSelectable(op('a', { status: 'committed' }))).toBe(false)
    expect(isBulkSelectable(op('a', { preview_data: {} }))).toBe(false)
    expect(isBulkSelectable(op('a', { preview_data: { name: 'Kund AB', period_status: { status: 'locked' } } }))).toBe(false)
    expect(isBulkSelectable(op('a', { preview_data: { name: 'Kund AB', period_status: { status: 'closed' } } }))).toBe(false)
  })

  it('leaves out a high-risk proposal unless one acknowledgment covers its group', () => {
    expect(isBulkSelectable(op('a', { operation_type: 'create_voucher', risk_level: 'high', preview_data: { lines: [] } }))).toBe(false)
    expect(isBulkSelectable(sharedGroupOp('b'))).toBe(true)
    // A compliance warning takes it out of the group, and so out of the bulk.
    expect(isBulkSelectable(op('c', { operation_type: 'bulk_book_transactions', risk_level: 'high', preview_data: { compliance_warning: 'x' } }))).toBe(false)
  })

  it('leaves out one that skips the check for double booking, whatever its risk, and keeps one with another warning', () => {
    const booking = (extra: Partial<PendingOperation>) => op('a', { operation_type: 'categorize_transaction', risk_level: 'medium', preview_data: BOOKING, ...extra })
    expect(isBulkSelectable(booking({ params: { allow_duplicate: false } }))).toBe(true)
    expect(isBulkSelectable(booking({ preview_data: { ...BOOKING, compliance_warning: 'Underlag saknas' } }))).toBe(true)
    expect(isBulkSelectable(booking({ params: { allow_duplicate: true } }))).toBe(false)
    expect(isBulkSelectable(booking({ risk_level: 'low', params: { allow_duplicate: true } }))).toBe(false)
  })
})

describe('bulk action keys', () => {
  it('gives a registration of an already-booked invoice its own key, apart from the drafts it shares a type with', () => {
    expect(bulkActionKey(op('a', { operation_type: 'create_invoice' }))).toBe('create_invoice')
    expect(bulkActionKey(op('b', { operation_type: 'create_invoice', params: { mode: REGISTER_BOOKED_INVOICE_MODE } }))).toBe(
      'register_booked_invoice',
    )
    expect(
      bulkActionKey(op('c', { operation_type: 'create_supplier_invoice_from_inbox', params: { mode: REGISTER_BOOKED_INVOICE_MODE } })),
    ).toBe('register_booked_supplier_invoice')
  })

  it('counts a credit note registered on its own as a credit note, never as an invoice to pay', () => {
    const key = bulkActionKey(op('a', { operation_type: 'create_supplier_invoice_from_inbox', params: { own_credit: true } }))
    expect(key).toBe('credit_supplier_invoice')
    expect(bulkActionLabel(key, 2, (k) => k)).toBe('2 × type_credit_supplier_invoice.')
    expect(bulkActionKey(op('b', { operation_type: 'create_supplier_invoice_from_inbox' }))).toBe('create_supplier_invoice_from_inbox')
  })

  it('counts per key in the order the keys first appear', () => {
    const ops = [
      op('a', { operation_type: 'categorize_transaction' }),
      op('b'),
      op('c', { operation_type: 'categorize_transaction' }),
    ]
    expect(countByActionKey(ops)).toEqual([
      ['categorize_transaction', 2],
      ['create_customer', 1],
    ])
  })

  it('describes a known kind and a registration in its own sentence, any other by its label', () => {
    expect(bulkActionLabel('create_transaction', 3, t)).toBe('bulk_line_create_transaction{"count":3}')
    expect(bulkActionLabel('register_booked_invoice', 1, t)).toBe('bulk_line_register_booked_invoice{"count":1}')
    expect(bulkActionLabel('register_booked_supplier_invoice', 2, t)).toBe('bulk_line_register_booked_supplier_invoice{"count":2}')
    expect(bulkActionLabel('send_invoice', 2, t)).toBe('2 × type_send_invoice.')
  })
})

describe('the set a bulk approval runs', () => {
  it('keys a set by its ids whatever their order, so a changed set closes the open panel', () => {
    expect(bulkKeyOf([op('b'), op('a')])).toBe('a,b')
    expect(bulkKeyOf([op('a'), op('b')])).toBe(bulkKeyOf([op('b'), op('a')]))
    expect(bulkKeyOf([])).toBe('')
  })

  it('names each routine high-risk group once, and none for proposals outside them', () => {
    expect(acknowledgedGroupsOf([op('a'), sharedGroupOp('b'), sharedGroupOp('c')])).toEqual(['bulk_book_create_new'])
    expect(acknowledgedGroupsOf([op('a')])).toEqual([])
  })

  it('runs the oldest staged first, whatever order the list shows them in', () => {
    const ops = [
      op('newest', { created_at: '2026-12-22T09:00:00.000000Z' }),
      op('oldest', { created_at: '2026-12-20T09:00:00.000000Z' }),
      op('middle', { created_at: '2026-12-21T09:00:00.000000Z' }),
    ]
    expect(bulkCommitOrder(ops)).toEqual(['oldest', 'middle', 'newest'])
  })
})

describe('bulkOutcome', () => {
  const done = (id: string): BulkCommitItemResult => ({ id, status: 'committed' })

  it('says it went through and counts what was approved', () => {
    const outcome = bulkOutcome({ results: [done('a'), done('b')], ops: [op('a'), op('b')], t, invoiceDraftsCtaUseful: false })
    expect(outcome.title).toBe('bulk_done_title')
    expect(outcome.description).toBe('bulk_summary_committed{"count":2}')
    expect(outcome.failures).toEqual([])
    expect(outcome.cta).toBeNull()
  })

  it('puts each refusal on its row as the server said it, and what never ran as a reason to try again', () => {
    const results: BulkCommitItemResult[] = [
      done('a'),
      { id: 'b', status: 'failed', error: 'Kontot 5611 är inaktivt.' },
      { id: 'c', status: 'not_started' },
      { id: 'd', status: 'running' },
      { id: 'e', status: 'rejected' },
      { id: 'f', status: 'unconfirmed' },
    ]
    const outcome = bulkOutcome({ results, ops: ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => op(id)), t, invoiceDraftsCtaUseful: false })
    expect(outcome.title).toBe('bulk_partial_title')
    expect(outcome.failures).toEqual([
      { id: 'b', failure: { kind: 'refused', message: 'Kontot 5611 är inaktivt.' } },
      { id: 'c', failure: { kind: 'network', message: 'bulk_not_attempted' } },
      { id: 'f', failure: { kind: 'network', message: 'bulk_outcome_unconfirmed' } },
    ])
    expect(outcome.description).toBe(
      [
        'bulk_summary_committed{"count":1}, bulk_summary_running{"count":1}, bulk_summary_failed{"count":1}, bulk_summary_rejected{"count":1}, bulk_summary_unconfirmed{"count":1}, bulk_summary_not_started{"count":1}',
        'bulk_undone_on_rows',
      ].join('. '),
    )
  })

  it('says what still waits on its own and leads to the first of them', () => {
    const apart = op('apart', { operation_type: 'create_voucher', risk_level: 'high' })
    const outcome = bulkOutcome({ results: [done('a')], ops: [op('a'), apart], t, invoiceDraftsCtaUseful: false })
    expect(outcome.description).toBe('bulk_summary_committed{"count":1}. bulk_waiting_apart{"count":1}')
    expect(outcome.cta).toEqual({ kind: 'review_one', id: 'apart' })
  })

  it('counts one that skips the check for double booking among those that wait', () => {
    const left = op('b', { operation_type: 'categorize_transaction', risk_level: 'medium', params: { allow_duplicate: true }, preview_data: BOOKING })
    const outcome = bulkOutcome({ results: [done('a')], ops: [op('a'), left], t, invoiceDraftsCtaUseful: false })
    expect(outcome.description).toContain('bulk_waiting_apart{"count":1}')
  })

  it('leads to the invoice drafts once they are created, where bulk Bokför can take them', () => {
    const draft = op('a', { operation_type: 'create_invoice', preview_data: { customer_name: 'Kund AB', total: 100 } })
    const useful = bulkOutcome({ results: [done('a')], ops: [draft], t, invoiceDraftsCtaUseful: true })
    expect(useful.cta).toEqual({ kind: 'invoice_drafts' })
    expect(useful.description).toBe('bulk_summary_committed{"count":1}. bulk_invoice_drafts_hint')
    const deadEnd = bulkOutcome({ results: [done('a')], ops: [draft], t, invoiceDraftsCtaUseful: false })
    expect(deadEnd.cta).toBeNull()
  })

  it('counts payslip emails that got no clear answer', () => {
    const outcome = bulkOutcome({
      results: [{ id: 'a', status: 'committed', unconfirmed_payslips: 2 }],
      ops: [op('a')],
      t,
      invoiceDraftsCtaUseful: false,
    })
    expect(outcome.description).toBe('bulk_summary_committed{"count":1}. payslips_unclear_description{"count":2}')
  })

  it('says once what several approvals that went through left to look at', () => {
    const warning = { code: 'DUPLICATE_CHECK_FAILED', message: 'sv', message_en: 'en' }
    const outcome = bulkOutcome({
      results: [{ id: 'a', status: 'committed', warnings: [warning] }, { id: 'b', status: 'committed', warnings: [{ ...warning }] }, done('c')],
      ops: [op('a'), op('b'), op('c')],
      t,
      invoiceDraftsCtaUseful: false,
    })
    expect(outcome.warnings).toEqual([warning])
    expect(outcome.failures).toEqual([])
  })
})

describe('bulkRejectToast', () => {
  it('says the rejection, and the ones that failed in red', () => {
    expect(bulkRejectToast(undefined, t)).toEqual({ title: 'bulk_reject_done_title' })
    expect(bulkRejectToast({ rejected: 3, skipped: 0, failed: 0 }, t)).toEqual({
      title: 'bulk_reject_done_title',
      description: 'bulk_summary_rejected{"count":3}',
      variant: 'default',
    })
    expect(bulkRejectToast({ rejected: 1, skipped: 1, failed: 1 }, t)).toEqual({
      title: 'bulk_reject_done_with_errors',
      description: 'bulk_summary_rejected{"count":1}, bulk_summary_skipped{"count":1}, bulk_summary_failed{"count":1}',
      variant: 'destructive',
    })
  })
})
