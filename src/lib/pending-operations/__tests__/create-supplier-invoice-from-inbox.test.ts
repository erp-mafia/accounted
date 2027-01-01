/**
 * Unit tests for commitCreateSupplierInvoiceFromInbox: driven through the
 * public commitPendingOperation dispatcher (the executor itself is module-
 * private).
 *
 * Covers: happy path (accrual), idempotent re-commit on already-linked inbox,
 * missing inbox / supplier, duplicate invoice number, cash method skipping
 * the registration JE, and items-insert rollback of the parent invoice.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase, makeJournalEntry, makeSupplierInvoice } from '@/tests/helpers'
import type { PendingOperation, SupplierInvoice, SupplierInvoiceItem } from '@/types'

// suggestion_log records each inbox decision; its reads and writes are
// covered in lib/suggestion-log, not by this file's queued client.
// The pair guard's own reads have their suite (lib/operations/__tests__/inbox-pair-guard.test.ts).
// The company's momskoder, read by the reverse-charge account check
// (reverseChargeAccountRefusal): none configured.
vi.mock('@/lib/bookkeeping/chart-vat-treatments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/chart-vat-treatments')>()),
  fetchChartVatTreatments: vi.fn(async () => new Map()),
}))
vi.mock('@/lib/operations/inbox-pair-guard', () => ({ refuseWhenPairBooked: vi.fn(async () => null) }))
// The hard-block gate reads the company's blocks before the claim; this company has none.
vi.mock('@/lib/booking-review/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/booking-review/rules')>()),
  loadActiveBookingReviewRules: vi.fn(async () => []),
}))
vi.mock('@/lib/suggestion-log/inbox', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suggestion-log/inbox')>()),
  snapshotInboxExtraction: vi.fn(async (_supabase: unknown, companyId: string, item: { id: string; document_id?: string | null }) => ({
    companyId,
    inboxItemId: item.id,
    documentId: item.document_id ?? null,
    extraction: null,
    model: null,
  })),
  loadEntryLines: vi.fn(async () => []),
  recordInboxDecision: vi.fn(async () => undefined),
}))

vi.mock('@/lib/bookkeeping/supplier-invoice-entries', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/supplier-invoice-entries')>(
    '@/lib/bookkeeping/supplier-invoice-entries'
  )
  return {
    ...actual,
    createSupplierInvoiceRegistrationEntry: vi.fn(),
  }
})

vi.mock('@/lib/core/documents/document-service', async () => {
  const actual = await vi.importActual<typeof import('@/lib/core/documents/document-service')>(
    '@/lib/core/documents/document-service'
  )
  return {
    ...actual,
    linkToJournalEntry: vi.fn(),
  }
})

import { commitPendingOperation } from '../commit'
import { commitRefusalAnswer } from '../refusal-answer'
import { recordInboxDecision } from '@/lib/suggestion-log/inbox'
import {
  buildSupplierInvoiceRegistrationEntryInput,
  createSupplierInvoiceRegistrationEntry,
} from '@/lib/bookkeeping/supplier-invoice-entries'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'

function makePendingOp(overrides: Partial<PendingOperation> = {}): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'create_supplier_invoice_from_inbox',
    status: 'pending',
    title: 'test',
    params: {
      inbox_item_id: 'inbox-1',
      supplier_id: 'supplier-1',
      document_id: 'doc-1',
      supplier_invoice_number: 'INV-100',
      invoice_date: '2026-05-15',
      due_date: '2026-06-14',
      currency: 'SEK',
      exchange_rate: null,
      vat_treatment: 'standard_25',
      subtotal: 1000,
      vat_amount: 250,
      total: 1250,
      notes: null,
      items: [
        {
          line_number: 1,
          description: 'Konsulttjänst',
          quantity: 1,
          unit: 'st',
          unit_price: 1000,
          line_total: 1000,
          account_number: '6530',
          vat_rate: 0.25,
          vat_amount: 250,
        },
      ],
    },
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-05-15T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-05-15T00:00:00Z',
    ...overrides,
  } as PendingOperation
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: create_supplier_invoice_from_inbox', () => {
  // Issue #2980: a credit note is never a payable of its own, whichever way
  // the operation was staged (before the item read as one, or by hand).
  it.each([
    ['the item reads as a credit note', { documentKind: 'credit_note', totals: { total: 1250 } }, {}],
    ['the item has a negative net and VAT', { documentKind: 'supplier_invoice', totals: { subtotal: -1000, vatAmount: -250, total: 1250 } }, {}],
  ])('refuses the commit when %s, and registers nothing', async (_label, extracted, paramOverrides) => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // dispatcher CAS claim
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready', kind_hint: null, extracted_data: extracted },
      error: null,
    }) // inbox fetch
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const base = makePendingOp()
    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { ...base.params, ...paramOverrides } }),
    )

    expect(result.status).not.toBe('committed')
    expect(result.code).toBe('INBOX_ITEM_IS_CREDIT_NOTE')
    expect(findCall('supplier_invoices', 'insert')).toBeUndefined()
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })

  it('refuses the commit when the staged amounts are negative, and registers nothing', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // dispatcher CAS claim
    enqueue({ data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready', extracted_data: { documentKind: 'supplier_invoice', totals: { total: 1250 } } }, error: null })
    enqueue({ data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' }, error: null }) // supplier fetch
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: [], error: null }) // the invoices it could credit
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const base = makePendingOp()
    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { ...base.params, subtotal: -1000, vat_amount: -250, total: -1250 } }),
    )

    expect(result.status).not.toBe('committed')
    expect(result.code).toBe('INBOX_ITEM_IS_CREDIT_NOTE')
    expect(findCall('supplier_invoices', 'insert')).toBeUndefined()
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })

  it('a credit note staged on its own is registered below zero, as the approver saw it, and booked', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-100', voucher_number: 7, voucher_series: 'L' })
    )
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // dispatcher CAS claim
    enqueue({ data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready', extracted_data: { documentKind: 'credit_note', totals: { total: 1250 } } }, error: null })
    enqueue({ data: [], error: null }) // the invoices it could credit
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // whether the company registers one on its own
    enqueue({ data: [], error: null }) // the supplier's registered credits
    enqueue({ data: [], error: null }) // the invoices with its number
    enqueue({ data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' }, error: null }) // supplier fetch
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 42, error: null }) // get_next_arrival_number RPC
    enqueue({ data: makeSupplierInvoice({ id: 'inv-1', supplier_invoice_number: 'K-100', arrival_number: 42 }), error: null }) // supplier_invoices insert
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: [], error: null }) // still-pending twins of the same item
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const base = makePendingOp()
    const items = (base.params.items as Array<Record<string, unknown>>).map((item) => ({ ...item, unit_price: -1000, line_total: -1000, vat_amount: -250 }))
    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { ...base.params, own_credit: true, supplier_invoice_number: 'K-100', subtotal: -1000, vat_amount: -250, total: -1250, items } }),
    )

    expect(result).toMatchObject({ status: 'committed', data: { supplier_invoice_id: 'inv-1', registration_journal_entry_id: 'je-100' } })
    expect(findCall('supplier_invoices', 'insert')![0]).toMatchObject({
      supplier_invoice_number: 'K-100',
      subtotal: -1000,
      vat_amount: -250,
      total: -1250,
      remaining_amount: -1250,
    })
    expect(createSupplierInvoiceRegistrationEntry).toHaveBeenCalledTimes(1)
  })

  it('happy path (accrual): inserts invoice + items + JE, links document, marks inbox confirmed', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-100', voucher_number: 7, voucher_series: 'L' })
    )
    vi.mocked(linkToJournalEntry).mockResolvedValueOnce({
      id: 'doc-1',
      journal_entry_id: 'je-100',
    } as never)

    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // dispatcher CAS claim
    enqueue({
      data: { id: 'inbox-1', document_id: 'doc-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    }) // inbox fetch
    enqueue({
      data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' },
      error: null,
    }) // supplier fetch
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 42, error: null }) // get_next_arrival_number RPC
    enqueue({
      data: makeSupplierInvoice({ id: 'inv-1', supplier_invoice_number: 'INV-100', arrival_number: 42 }),
      error: null,
    }) // supplier_invoices insert
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: [{ id: 'op-twin' }], error: null }) // still-pending twins of the same item, rejected
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('committed')
    // An operation staged twice for the item must not wait for a second
    // approval (crm#1074); this one is 'committing', so only 'pending' rows go.
    expect(findCall('pending_operations', 'contains')).toEqual(['params', { inbox_item_id: 'inbox-1' }])
    expect(findCalls('pending_operations', 'eq')).toContainEqual(['status', 'pending'])
    // Every key of it: integrations read this as the operation's result, as
    // POST /pending-operations/{id}/approve documents it. Change both together.
    expect(result.data).toEqual({
      supplier_invoice_id: 'inv-1',
      inbox_item_id: 'inbox-1',
      registration_journal_entry_id: 'je-100',
      arrival_number: 42,
    })
    expect(createSupplierInvoiceRegistrationEntry).toHaveBeenCalledTimes(1)
    expect(linkToJournalEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      'doc-1',
      'je-100',
      // Booked from the document inside an approval of a staged operation.
      expect.objectContaining({ link_basis: 'agent_proposed_user_approved' }),
    )
    // The registration is recorded against the model's reading of the underlag.
    expect(vi.mocked(recordInboxDecision)).toHaveBeenCalledWith(
      expect.objectContaining({ inboxItemId: 'inbox-1' }),
      expect.objectContaining({ supplier_invoice_id: 'inv-1', journal_entry_id: 'je-100' }),
      expect.any(String),
      [{ id: 'already_booked', result: 'pass', detail: null }, { id: 'payee_alert', result: 'pass', detail: null }],
    )
  })

  // accounted#15: approval stores the account the document states, read from
  // the item's extraction like the dashboard and v1 doors, never from the
  // staged backfill (which held only what the card lacked).
  const scannedInbox = (supplier: Record<string, unknown>) => ({
    id: 'inbox-1',
    created_supplier_invoice_id: null,
    status: 'ready',
    extracted_data: { supplier: { name: 'Acme AB', ...supplier } },
  })

  it('approval fills the bankgiro the supplier lacks, read from the scan', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-100', voucher_number: 7, voucher_series: 'L' })
    )

    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // dispatcher CAS claim
    enqueue({ data: scannedInbox({ bankgiro: '5050-1055' }), error: null }) // inbox fetch
    enqueue({ data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' }, error: null }) // supplier fetch
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    // The payee check before the card is touched: an empty card, a supplier never paid.
    enqueue({ data: { bankgiro: null, plusgiro: null, bank_account: null, clearing_number: null, account_number: null, iban: null }, error: null })
    enqueue({ data: [], error: null }) // the supplier's paid invoices: none
    enqueue({ data: 42, error: null }) // get_next_arrival_number RPC
    enqueue({ data: makeSupplierInvoice({ id: 'inv-1', supplier_invoice_number: 'INV-100' }), error: null }) // supplier_invoices insert
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: [], error: null }) // still-pending twins of the same item
    enqueue({ data: { bankgiro: null, plusgiro: null, iban: null, bic: null }, error: null }) // supplier payment columns
    enqueue({ data: null, error: null }) // suppliers update
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp())

    expect(result.status).toBe('committed')
    expect(findCall('suppliers', 'update')).toEqual([{ bankgiro: '5050-1055', plusgiro: null, iban: null, bic: null }])
    // The invoice keeps what the document states.
    expect(findCall('supplier_invoices', 'insert')![0]).toMatchObject({ payee_bankgiro: '5050-1055' })
    expect(result.data).not.toHaveProperty('warnings')
  })

  it('approval stores a bankgiro that differs from the card on the invoice, leaves the card alone and says why the payment waits', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-100', voucher_number: 7, voucher_series: 'L' })
    )

    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // dispatcher CAS claim
    enqueue({ data: scannedInbox({ bankgiro: '5050-1055' }), error: null }) // inbox fetch
    enqueue({ data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' }, error: null }) // supplier fetch
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    // The card pays another bankgiro: changed, so no backfill and no paid-history read.
    enqueue({ data: { bankgiro: '5402-0102', plusgiro: null, bank_account: null, clearing_number: null, account_number: null, iban: null }, error: null })
    enqueue({ data: 42, error: null }) // get_next_arrival_number RPC
    enqueue({ data: makeSupplierInvoice({ id: 'inv-1', supplier_invoice_number: 'INV-100' }), error: null }) // supplier_invoices insert
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: [], error: null }) // still-pending twins of the same item
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp())

    expect(result.status).toBe('committed')
    expect(findCall('suppliers', 'update')).toBeUndefined()
    expect(findCall('supplier_invoices', 'insert')![0]).toMatchObject({
      payee_bankgiro: '5050-1055',
      payee_plusgiro: null,
      payee_iban: null,
      payee_bic: null,
    })
    expect(result.data).toMatchObject({ warnings: [{ code: 'SUPPLIER_PAYEE_CHANGED' }] })
  })

  it('an operation staged before accounted#15 still stores the account the document states, not the staged backfill', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-100', voucher_number: 7, voucher_series: 'L' })
    )

    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // dispatcher CAS claim
    enqueue({ data: scannedInbox({ bankgiro: '5050-1055', iban: 'SE45 5000 0000 0583 9825 7466' }), error: null }) // inbox fetch
    enqueue({ data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' }, error: null }) // supplier fetch
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: { bankgiro: '5402-0102', plusgiro: null, bank_account: null, clearing_number: null, account_number: null, iban: null }, error: null })
    enqueue({ data: 42, error: null }) // get_next_arrival_number RPC
    enqueue({ data: makeSupplierInvoice({ id: 'inv-1', supplier_invoice_number: 'INV-100' }), error: null }) // supplier_invoices insert
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: [], error: null }) // still-pending twins of the same item
    enqueue({ data: null, error: null }) // dispatcher's commit update

    // The old staging kept only what the card lacked: the IBAN, never the
    // bankgiro that differs from the card's.
    const base = makePendingOp()
    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { ...base.params, supplier_payment_details: { iban: 'SE4550000000058398257466' } } }),
    )

    expect(result.status).toBe('committed')
    expect(findCall('supplier_invoices', 'insert')![0]).toMatchObject({
      payee_bankgiro: '5050-1055',
      payee_iban: 'SE4550000000058398257466',
    })
    expect(findCall('suppliers', 'update')).toBeUndefined()
    expect(result.data).toMatchObject({ warnings: [{ code: 'SUPPLIER_PAYEE_CHANGED' }] })
  })

  it('idempotency: re-fired commit on an already-converted inbox returns the existing invoice without rework', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: 'inv-existing', status: 'confirmed' },
      error: null,
    }) // inbox already linked
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      supplier_invoice_id: 'inv-existing',
      idempotent: true,
    })
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
    expect(linkToJournalEntry).not.toHaveBeenCalled()
  })

  const TIMED_OUT = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
  it.each([
    [
      'whose item another invoice took',
      // Its rows, the claim on the item, its delete, who took the item.
      [{}, { data: [] }, TIMED_OUT, { data: { created_supplier_invoice_id: 'inv-other' } }],
      /Bokför inte fakturan som sparades, utan ta bort den/,
      /Do not book the invoice that was saved: delete it/,
    ],
    // Its rows, its delete.
    ['without rows', [TIMED_OUT, TIMED_OUT], /går inte att bokföra\. Ta bort den/, /cannot be booked\. Delete it/],
  ])('an approval that leaves an invoice %s says in both languages to delete it, and closes the proposal', async (_which, answers, sv, en) => {
    const { supabase, enqueue, enqueueMany, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' }, error: null }) // inbox fetch
    enqueue({ data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' }, error: null }) // supplier fetch
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 42, error: null }) // get_next_arrival_number RPC
    enqueue({ data: makeSupplierInvoice({ id: 'inv-1' }), error: null }) // supplier_invoices insert
    enqueueMany(answers)
    enqueue({ data: null, error: null }) // dispatcher's update

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp())

    // Refused, never read as done; and closed, so no second approval registers it again.
    expect(result).toMatchObject({
      status: 'rejected',
      operation_status: 'rejected',
      http_status: 409,
      code: 'SI_CREATE_KEPT_UNBOOKED',
      data: { supplier_invoice_id: 'inv-1' },
    })
    // What v1 approve and the app answer: the registry's own English says to book it.
    expect(commitRefusalAnswer(result)).toEqual({ messageSv: expect.stringMatching(sv), messageEn: expect.stringMatching(en) })
    expect(findCalls('pending_operations', 'update').at(-1)?.[0]).toMatchObject({
      status: 'rejected',
      result_data: { reason: expect.stringMatching(sv), details: { supplier_invoice_id: 'inv-1' } },
    })
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })

  it('returns 404 when the inbox item does not exist', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: null, error: null }) // inbox fetch: empty
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(404)
    expect(result.code).toBe('INBOX_ITEM_NOT_FOUND')
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })

  it('keeps the proposal pending when the inbox item read fails, and registers nothing', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }) // inbox fetch fails
    enqueue({ data: null, error: null }) // dispatcher: back to pending

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result).toMatchObject({ status: 'failed', code: 'TRANSIENT_ERROR', operation_status: 'pending' })
    expect(calls.filter((c) => c.table === 'supplier_invoices')).toEqual([])
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })

  it('returns 404 when the supplier no longer exists', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({ data: null, error: null }) // supplier fetch: empty
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(404)
    expect(result.code).toBe('SUPPLIER_NOT_FOUND')
  })

  it('keeps the proposal pending when the supplier read fails, and registers nothing', async () => {
    const { supabase, enqueue, calls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }) // supplier fetch fails
    enqueue({ data: null, error: null }) // dispatcher: back to pending

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result).toMatchObject({ status: 'failed', code: 'TRANSIENT_ERROR', operation_status: 'pending' })
    expect(calls.filter((c) => c.table === 'supplier_invoices')).toEqual([])
    const statuses = calls
      .filter((c) => c.table === 'pending_operations' && c.method === 'update')
      .map((c) => (c.args[0] as { status?: string }).status)
    expect(statuses.at(-1)).toBe('pending')
  })

  it('returns 409 with Swedish message on duplicate invoice number (PG 23505)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 42, error: null }) // arrival number
    enqueue({
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint "idx_supplier_invoices_company_supplier_number"' },
    }) // invoice insert fails
    enqueue({ data: [{ id: 'inv-existing', supplier_invoice_number: 'INV-100', status: 'registered' }], error: null }) // the invoice that holds the number
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.code).toBe('SI_CREATE_DUPLICATE_INVOICE_NUMBER')
    expect(result.error).toMatch(/finns redan/)
  })

  it('skips the registration JE and document link for cash-method companies', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'cash' }, error: null }) // company_settings → cash
    enqueue({ data: 42, error: null }) // arrival number
    enqueue({
      data: makeSupplierInvoice({ id: 'inv-cash', supplier_invoice_number: 'INV-100' }),
      error: null,
    }) // invoice insert
    enqueue({ data: null, error: null }) // items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      supplier_invoice_id: 'inv-cash',
      registration_journal_entry_id: null,
    })
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
    expect(linkToJournalEntry).not.toHaveBeenCalled()
  })

  // #73: ML 2023:200 7 kap. 26 § puts an EU goods acquisition's moms in the
  // invoice's period whatever the method, so the approval registers it.
  it('posts the registration JE for an EU goods acquisition under the cash method', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-goods', voucher_number: 11 })
    )
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'EU Vendor SA', supplier_type: 'eu_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'cash' }, error: null }) // company_settings → cash
    enqueue({ data: 51, error: null }) // arrival number
    enqueue({
      data: makeSupplierInvoice({
        id: 'inv-goods', supplier_invoice_number: 'INV-G-1', vat_treatment: 'reverse_charge',
        reverse_charge: true, reverse_charge_kind: 'eu_goods',
      }),
      error: null,
    }) // invoice insert
    enqueue({ data: null, error: null }) // items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({
        params: {
          inbox_item_id: 'inbox-1',
          supplier_id: 'supplier-1',
          document_id: null,
          supplier_invoice_number: 'INV-G-1',
          invoice_date: '2026-03-10',
          due_date: '2026-05-20',
          currency: 'SEK',
          vat_treatment: 'reverse_charge',
          reverse_charge_kind: 'eu_goods',
          subtotal: 1000,
          vat_amount: 0,
          total: 1000,
          notes: null,
          items: [
            { line_number: 1, description: 'Varor', quantity: 1, unit: 'st', unit_price: 1000, line_total: 1000, account_number: '4010', vat_rate: 0, vat_amount: 0 },
          ],
        },
      }),
    )

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ supplier_invoice_id: 'inv-goods', registration_journal_entry_id: 'je-goods' })
    expect(createSupplierInvoiceRegistrationEntry).toHaveBeenCalledTimes(1)
  })

  it('persists document_id on the supplier_invoices row (so it can carry to the payment verifikat under cash method)', async () => {
    let capturedInsert: Record<string, unknown> | null = null
    const { supabase, enqueue } = createQueuedMockSupabase()
    const originalFrom = supabase.from
    ;(supabase as { from: unknown }).from = vi.fn().mockImplementation((table: string) => {
      if (table === 'supplier_invoices') {
        return {
          insert: (row: Record<string, unknown>) => {
            capturedInsert = row
            return {
              select: () => ({
                single: () =>
                  Promise.resolve({
                    data: makeSupplierInvoice({ id: 'inv-cash', supplier_invoice_number: 'INV-100' }),
                    error: null,
                  }),
              }),
            }
          },
        }
      }
      return (originalFrom as (t: string) => unknown)(table)
    })

    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'inbox-1', document_id: 'doc-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    }) // inbox fetch
    enqueue({
      data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' },
      error: null,
    }) // supplier fetch
    enqueue({ data: { accounting_method: 'cash' }, error: null }) // company_settings → cash
    enqueue({ data: 42, error: null }) // arrival number
    // supplier_invoices insert handled by the override above
    enqueue({ data: null, error: null }) // items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('committed')
    // The item's document must land on the row so mark-paid can attach it to
    // the kontantmetoden cash verifikat.
    expect(capturedInsert).toMatchObject({ document_id: 'doc-1' })
  })

  it('rolls back the parent invoice when item insert fails (no orphan supplier_invoices row)', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 42, error: null })
    enqueue({
      data: makeSupplierInvoice({ id: 'inv-doomed', supplier_invoice_number: 'INV-100' }),
      error: null,
    })
    enqueue({ data: null, error: { message: 'items constraint violation' } }) // items insert fails
    enqueue({ data: null, error: null }) // rollback delete
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(500)
    expect(findCall('supplier_invoices', 'delete')).toBeDefined()
    // JE should never have been attempted given items failed
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })

  it('returns 400 when subtotal/vat_amount/total are non-finite (tampered staged params)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({
        params: {
          inbox_item_id: 'inbox-1',
          supplier_id: 'supplier-1',
          supplier_invoice_number: 'INV-100',
          invoice_date: '2026-05-15',
          due_date: '2026-06-14',
          currency: 'SEK',
          // String values where numbers are required: Number(x) || 0 used to
          // silently produce a zero-value invoice.
          subtotal: 'not a number',
          vat_amount: null,
          total: undefined,
          items: [{ description: 'x', line_total: 100, account_number: '6530' }],
        },
      }),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.error).toMatch(/finite numbers/)
  })

  it('zeroes per-line VAT when vat_treatment is reverse_charge (RC invariant)', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-rc', voucher_number: 9 })
    )

    let capturedItems: unknown = null
    const { supabase, enqueue } = createQueuedMockSupabase()
    // We intercept the supplier_invoice_items insert by overriding the .from
    // handler on a per-table basis.
    const originalFrom = supabase.from
    ;(supabase as { from: unknown }).from = vi.fn().mockImplementation((table: string) => {
      if (table === 'supplier_invoice_items') {
        return {
          insert: (rows: unknown) => {
            capturedItems = rows
            return { select: () => Promise.resolve({ data: [], error: null }) }
          },
        }
      }
      return (originalFrom as (t: string) => unknown)(table)
    })

    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'EU Vendor SA', supplier_type: 'eu_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 50, error: null }) // arrival number
    enqueue({
      data: makeSupplierInvoice({
        id: 'inv-rc',
        supplier_invoice_number: 'INV-RC-1',
        vat_treatment: 'reverse_charge',
        reverse_charge: true,
      }),
      error: null,
    })
    // supplier_invoice_items.insert handled by the override above
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({
        params: {
          inbox_item_id: 'inbox-1',
          supplier_id: 'supplier-1',
          document_id: null,
          supplier_invoice_number: 'INV-RC-1',
          invoice_date: '2026-05-15',
          due_date: '2026-06-14',
          currency: 'EUR',
          exchange_rate: 11.5,
          vat_treatment: 'reverse_charge',
          subtotal: 1000,
          vat_amount: 0,
          total: 1000,
          notes: null,
          // Tampered: vat_rate and vat_amount set despite RC. Executor must
          // zero these so the per-line VAT doesn't sneak into 2641.
          items: [
            {
              line_number: 1,
              description: 'Konsulttjänst EU',
              quantity: 1,
              unit: 'st',
              unit_price: 1000,
              line_total: 1000,
              account_number: '4535',
              vat_rate: 0.25,
              vat_amount: 250,
            },
          ],
        },
      }),
    )

    expect(result.status).toBe('committed')
    const items = capturedItems as Array<{ vat_rate: number; vat_amount: number }>
    expect(items[0].vat_rate).toBe(0)
    expect(items[0].vat_amount).toBe(0)
  })

  it('registers the net as payable under reverse charge even when the staged header carries the gross (feedback 366701)', async () => {
    // Anthropic invoice ZC8NEUGS-0001: subtotal 919.20 / vat 229.80 / total
    // 1149.00 staged verbatim with vat_treatment reverse_charge. The
    // registration entry credits 2440 with the line nets (919.20), so an
    // executor that wrote total 1149 / remaining 1149 left the reskontra
    // 229.80 above the GL and the payment match could never settle. An op
    // staged before the staging-side fix, or a tampered one, still looks
    // like this: the executor must derive the payable from the items.
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-rc-net', voucher_number: 11 })
    )

    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'Anthropic, PBC', supplier_type: 'non_eu_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 51, error: null }) // arrival number
    enqueue({
      data: makeSupplierInvoice({
        id: 'inv-rc-net',
        supplier_invoice_number: 'ZC8NEUGS-0001',
        vat_treatment: 'reverse_charge',
        reverse_charge: true,
        subtotal: 919.2,
        vat_amount: 0,
        total: 919.2,
      }),
      error: null,
    })
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({
        params: {
          inbox_item_id: 'inbox-1',
          supplier_id: 'supplier-1',
          document_id: null,
          supplier_invoice_number: 'ZC8NEUGS-0001',
          invoice_date: '2026-08-01',
          due_date: '2026-08-31',
          currency: 'SEK',
          exchange_rate: null,
          vat_treatment: 'reverse_charge',
          // Stale/tampered header: the document's gross, not the net.
          subtotal: 1149,
          vat_amount: 229.8,
          total: 1149,
          notes: null,
          items: [
            {
              line_number: 1,
              description: 'Claude API usage',
              quantity: 1,
              unit: 'st',
              unit_price: 919.2,
              line_total: 919.2,
              account_number: '6540',
              vat_rate: 0.25,
              vat_amount: 229.8,
            },
          ],
        },
      }),
    )

    expect(result.status).toBe('committed')
    const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    expect(row.reverse_charge).toBe(true)
    expect(row.subtotal).toBe(919.2)
    expect(row.vat_amount).toBe(0)
    expect(row.total).toBe(919.2)
    expect(row.remaining_amount).toBe(919.2)
    // SEK invoice: the SEK columns follow the same net to the öre.
    expect(row.subtotal_sek).toBe(919.2)
    expect(row.vat_amount_sek).toBe(0)
    expect(row.total_sek).toBe(919.2)
  })

  // Issue #2553: exempt and export carry no Swedish moms, so a staged op
  // that still shows a rate (OCR, a stale op, the column default) must not
  // write it: the engine books no 2641 for these treatments, and a header
  // carrying VAT would leave the reskontra above what 2440 is credited.
  for (const treatment of ['exempt', 'export'] as const) {
    it(`zeroes per-line VAT and registers the net under vat_treatment ${treatment}`, async () => {
      vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(
        makeJournalEntry({ id: `je-${treatment}`, voucher_number: 13 })
      )

      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
      enqueue({
        data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
        error: null,
      })
      enqueue({
        data: { id: 'supplier-1', name: 'Handelsbanken', supplier_type: 'swedish_business' },
        error: null,
      })
      enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
      enqueue({ data: 53, error: null }) // arrival number
      enqueue({
        data: makeSupplierInvoice({
          id: `inv-${treatment}`,
          supplier_invoice_number: 'BANK-1',
          vat_treatment: treatment,
          subtotal: 1000,
          vat_amount: 0,
          total: 1000,
        }),
        error: null,
      })
      enqueue({ data: null, error: null }) // supplier_invoice_items insert
      enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
      enqueue({ data: null, error: null }) // supplier_invoices update with JE id
      enqueue({ data: null, error: null }) // dispatcher's commit update

      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        makePendingOp({
          params: {
            inbox_item_id: 'inbox-1',
            supplier_id: 'supplier-1',
            document_id: null,
            supplier_invoice_number: 'BANK-1',
            invoice_date: '2026-08-01',
            due_date: '2026-08-31',
            currency: 'SEK',
            exchange_rate: null,
            vat_treatment: treatment,
            // Stale/tampered header + line: 25 % on a supply that carries none.
            subtotal: 1000,
            vat_amount: 250,
            total: 1250,
            notes: null,
            items: [
              {
                line_number: 1,
                description: 'Bankavgift',
                quantity: 1,
                unit: 'st',
                unit_price: 1000,
                line_total: 1000,
                account_number: '6570',
                vat_rate: 0.25,
                vat_amount: 250,
              },
            ],
          },
        }),
      )

      expect(result.status).toBe('committed')
      const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
      expect(row.vat_treatment).toBe(treatment)
      expect(row.subtotal).toBe(1000)
      expect(row.vat_amount).toBe(0)
      expect(row.total).toBe(1000)
      expect(row.remaining_amount).toBe(1000)
      const [itemRows] = findCall('supplier_invoice_items', 'insert') as [Array<Record<string, unknown>>]
      expect(itemRows[0].vat_rate).toBe(0)
      expect(itemRows[0].vat_amount).toBe(0)
    })
  }

  it('leaves a domestic invoice header untouched (the gross stays the payable)', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(
      makeJournalEntry({ id: 'je-dom', voucher_number: 12 })
    )

    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 52, error: null }) // arrival number
    enqueue({
      data: makeSupplierInvoice({ id: 'inv-dom', supplier_invoice_number: 'INV-100' }),
      error: null,
    })
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp())

    expect(result.status).toBe('committed')
    const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    expect(row.reverse_charge).toBe(false)
    expect(row.subtotal).toBe(1000)
    expect(row.vat_amount).toBe(250)
    expect(row.total).toBe(1250)
    expect(row.remaining_amount).toBe(1250)
  })

  it('normalizes percent-shaped staged vat_rate (25) to the decimal convention on insert (issue #310)', async () => {
    let capturedItems: unknown = null
    const { supabase, enqueue } = createQueuedMockSupabase()
    const originalFrom = supabase.from
    ;(supabase as { from: unknown }).from = vi.fn().mockImplementation((table: string) => {
      if (table === 'supplier_invoice_items') {
        return {
          insert: (rows: unknown) => {
            capturedItems = rows
            return { select: () => Promise.resolve({ data: [], error: null }) }
          },
        }
      }
      return (originalFrom as (t: string) => unknown)(table)
    })

    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'cash' }, error: null }) // cash: skips the JE
    enqueue({ data: 42, error: null }) // arrival number
    enqueue({
      data: makeSupplierInvoice({ id: 'inv-pct', supplier_invoice_number: 'INV-100' }),
      error: null,
    })
    // supplier_invoice_items.insert handled by the override above
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const op = makePendingOp()
    op.params = {
      ...(op.params as Record<string, unknown>),
      // The header matches the lines incl. VAT (the totals gate, feedback seq 983757).
      subtotal: 1500,
      total: 1750,
      items: [
        {
          line_number: 1,
          description: 'Konsulttjänst',
          quantity: 1,
          unit: 'st',
          unit_price: 1000,
          line_total: 1000,
          account_number: '6530',
          // Percent-shaped: staged before the issue #310 fix. Inserting 25
          // as-is would book 2500 % VAT via groupVatByRate downstream.
          vat_rate: 25,
          vat_amount: 250,
        },
        {
          line_number: 2,
          description: 'Utländsk tjänst',
          quantity: 1,
          unit: 'st',
          unit_price: 500,
          line_total: 500,
          account_number: '4531',
          // Foreign decimal rate: outside the statutory set, snaps to 0.
          vat_rate: 0.19,
          vat_amount: 0,
        },
      ],
    }

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    const items = capturedItems as Array<{ vat_rate: number; vat_amount: number }>
    expect(items[0].vat_rate).toBe(0.25)
    expect(items[0].vat_amount).toBe(250)
    expect(items[1].vat_rate).toBe(0)
  })

  it('JE-failure rollback takes the invoice out, its items with it (ON DELETE CASCADE)', async () => {
    // An orphan would understate leverantörsskuld on the momsdeklaration.
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockRejectedValueOnce(
      new Error('engine error: balance check failed')
    )

    const deleteCalls: string[] = []
    const { supabase, enqueue } = createQueuedMockSupabase()
    const originalFrom = supabase.from
    ;(supabase as { from: unknown }).from = vi.fn().mockImplementation((table: string) => {
      const chain = (originalFrom as (t: string) => unknown)(table) as {
        delete?: () => unknown
      } & Record<string, unknown>
      if (table === 'supplier_invoice_items' || table === 'supplier_invoices') {
        // Trap delete calls so we can assert order.
        return new Proxy(chain, {
          get(target, prop) {
            if (prop === 'delete') {
              return () => {
                deleteCalls.push(table)
                return target.delete!()
              }
            }
            return (target as Record<string | symbol, unknown>)[prop]
          },
        })
      }
      return chain
    })

    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 42, error: null })
    enqueue({
      data: makeSupplierInvoice({ id: 'inv-rollback', supplier_invoice_number: 'INV-X' }),
      error: null,
    })
    enqueue({ data: null, error: null }) // items insert succeeds
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    // JE throws: rollback path runs
    enqueue({ data: null, error: null }) // invoice_inbox_items given back
    enqueue({ data: null, error: null }) // parent delete
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(500)
    expect(deleteCalls).toEqual(['supplier_invoices'])
  })

  it('returns 400 when required staged params are missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({
        params: {
          // Tampered or partial staged params: missing supplier_id + items
          inbox_item_id: 'inbox-1',
          supplier_invoice_number: 'INV-100',
          invoice_date: '2026-05-15',
        },
      }),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })
})

describe('commitPendingOperation: create_supplier_invoice_from_inbox: dimensions propagation (PR7)', () => {
  /**
   * Capture both the supplier_invoices parent insert and the
   * supplier_invoice_items rows (cash method: no JE, shortest queue).
   */
  function withInsertCapture(supabase: ReturnType<typeof createQueuedMockSupabase>['supabase']) {
    const captured: {
      invoice: Record<string, unknown> | null
      items: Array<Record<string, unknown>> | null
    } = { invoice: null, items: null }

    const originalFrom = supabase.from
    ;(supabase as { from: unknown }).from = vi.fn().mockImplementation((table: string) => {
      if (table === 'supplier_invoices') {
        return {
          insert: (row: Record<string, unknown>) => {
            captured.invoice = row
            return {
              select: () => ({
                single: () =>
                  Promise.resolve({
                    data: makeSupplierInvoice({ id: 'inv-dims', supplier_invoice_number: 'INV-100' }),
                    error: null,
                  }),
              }),
            }
          },
        }
      }
      if (table === 'supplier_invoice_items') {
        return {
          insert: (rows: Array<Record<string, unknown>>) => {
            captured.items = rows
            return { select: () => Promise.resolve({ data: [], error: null }) }
          },
        }
      }
      return (originalFrom as (t: string) => unknown)(table)
    })

    return captured
  }

  /** Queue for the cash-method path with both inserts intercepted above. */
  function enqueueCashFlow(enqueue: ReturnType<typeof createQueuedMockSupabase>['enqueue']) {
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    }) // inbox fetch
    enqueue({
      data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' },
      error: null,
    }) // supplier fetch
    enqueue({ data: { accounting_method: 'cash' }, error: null }) // company_settings
    enqueue({ data: 42, error: null }) // arrival number RPC
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // dispatcher's commit update
  }

  it('staged default_dimensions lands on the supplier_invoices row and item bags on the item rows', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const captured = withInsertCapture(supabase)
    enqueueCashFlow(enqueue)

    const op = makePendingOp()
    op.params = {
      ...(op.params as Record<string, unknown>),
      default_dimensions: { '1': 'KS01' },
      // The header matches the lines incl. VAT (the totals gate, feedback seq 983757).
      subtotal: 1100,
      vat_amount: 275,
      total: 1375,
      items: [
        {
          line_number: 1,
          description: 'Konsulttjänst',
          quantity: 1,
          unit: 'st',
          unit_price: 1000,
          line_total: 1000,
          account_number: '6530',
          vat_rate: 0.25,
          vat_amount: 250,
          dimensions: { '6': 'P001' },
        },
        {
          line_number: 2,
          description: 'Frakt',
          quantity: 1,
          unit: 'st',
          unit_price: 100,
          line_total: 100,
          account_number: '5710',
          vat_rate: 0.25,
          vat_amount: 25,
          // No dims staged on this row.
        },
      ],
    }

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(captured.invoice).toMatchObject({ default_dimensions: { '1': 'KS01' } })
    expect(captured.items).toHaveLength(2)
    expect(captured.items![0]).toMatchObject({ account_number: '6530', dimensions: { '6': 'P001' } })
    // Absent bag defaults to {} on the row.
    expect(captured.items![1]).toMatchObject({ account_number: '5710', dimensions: {} })
  })

  it('defaults to {} when absent and coerces an INVALID staged bag away (drift/tamper gate)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const captured = withInsertCapture(supabase)
    enqueueCashFlow(enqueue)

    const op = makePendingOp()
    op.params = {
      ...(op.params as Record<string, unknown>),
      // '0' is not a valid SIE dimension number: the whole bag is rejected.
      default_dimensions: { '0': 'X' },
      items: [
        {
          line_number: 1,
          description: 'Konsulttjänst',
          quantity: 1,
          unit: 'st',
          unit_price: 1000,
          line_total: 1000,
          account_number: '6530',
          vat_rate: 0.25,
          vat_amount: 250,
          // Empty code fails the schema: the whole bag is rejected.
          dimensions: { '1': '' },
        },
      ],
    }

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(captured.invoice).toMatchObject({ default_dimensions: {} })
    expect(captured.items![0]).toMatchObject({ dimensions: {} })
  })
})

describe('commitPendingOperation: create_supplier_invoice_from_inbox honours defer_invoice_booking (#967)', () => {
  it('registers WITHOUT the registration JE when the company defers invoice booking', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockClear()
    vi.mocked(linkToJournalEntry).mockClear()
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual', defer_invoice_booking: true }, error: null }) // company_settings
    enqueue({ data: 42, error: null }) // arrival number
    enqueue({
      data: makeSupplierInvoice({ id: 'inv-deferred', supplier_invoice_number: 'INV-100' }),
      error: null,
    }) // invoice insert
    enqueue({ data: null, error: null }) // items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      supplier_invoice_id: 'inv-deferred',
      registration_journal_entry_id: null,
    })
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
    expect(linkToJournalEntry).not.toHaveBeenCalled()
  })
})

describe('commitPendingOperation: create_supplier_invoice_from_inbox: input violations surface as SI_CREATE_INVALID_INPUT', () => {
  // A real case (an inbox item,
  // a bank fee with no due date
  // on the document): the INSERT failed with "null value in column
  // \"due_date\" of relation \"supplier_invoices\" violates not-null
  // constraint", the executor mapped only 23505, and the agent saw a bare
  // "Failed to create supplier invoice" twice. Staging now defaults the date;
  // this covers the executor half so a stale or tampered op is still
  // actionable.

  it('rejects a staged op with no due_date before burning an ankomstnummer', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp()
    const params = { ...(op.params as Record<string, unknown>) }
    delete params.due_date
    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params }),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.code).toBe('SI_CREATE_INVALID_INPUT')
    expect(result.error).toMatch(/due_date/)
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('maps PG 23502 (not_null_violation) to SI_CREATE_INVALID_INPUT naming the column', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'SEB', supplier_type: 'swedish_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 42, error: null }) // arrival number
    enqueue({
      data: null,
      error: {
        code: '23502',
        message: 'null value in column "due_date" of relation "supplier_invoices" violates not-null constraint',
        details: 'Failing row contains (...)',
      },
    }) // invoice insert fails
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      // A stale op staged before the due-date default existed.
      makePendingOp({ params: { ...(makePendingOp().params as Record<string, unknown>), due_date: 'stale' } }),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.code).toBe('SI_CREATE_INVALID_INPUT')
    expect(result.error).toMatch(/due_date/)
    expect(result.error).toMatch(/23502/)
    // The failing-row echo from pg never reaches the caller.
    expect(result.error).not.toMatch(/Failing row/)
  })

  it('maps PG 23514 (check_violation) to SI_CREATE_INVALID_INPUT naming the constraint', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'SEB', supplier_type: 'swedish_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 42, error: null }) // arrival number
    enqueue({
      data: null,
      error: {
        code: '23514',
        message: 'new row for relation "supplier_invoices" violates check constraint "supplier_invoices_vat_treatment_check"',
      },
    }) // invoice insert fails
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.code).toBe('SI_CREATE_INVALID_INPUT')
    expect(result.error).toMatch(/supplier_invoices_vat_treatment_check/)
  })

  it('keeps the generic 500 for other insert failures', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null })
    enqueue({
      data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' },
      error: null,
    })
    enqueue({
      data: { id: 'supplier-1', name: 'SEB', supplier_type: 'swedish_business' },
      error: null,
    })
    enqueue({ data: { accounting_method: 'accrual' }, error: null }) // company_settings
    enqueue({ data: 42, error: null }) // arrival number
    enqueue({
      data: null,
      error: { code: '42P01', message: 'relation "supplier_invoices" does not exist' },
    }) // invoice insert fails
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp(),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(500)
    expect(result.code).toBeUndefined()
    expect(result.error).toBe('Failed to create supplier invoice')
  })
})

/**
 * The registration verifikat the real generator builds from what the executor
 * handed createSupplierInvoiceRegistrationEntry (only the fiscal-period lookup
 * is stubbed), with the header the executor inserted.
 */
async function postedLines(insertedHeader: Record<string, unknown>) {
  const [, , , invoice, items, supplierType, supplierName] =
    vi.mocked(createSupplierInvoiceRegistrationEntry).mock.calls[0]
  const periodChain: unknown = new Proxy(
    {},
    {
      get: (_t, prop) =>
        prop === 'then'
          ? (resolve: (v: unknown) => void) => resolve({ data: [{ id: 'period-1' }], error: null })
          : () => periodChain,
    },
  )
  const input = await buildSupplierInvoiceRegistrationEntryInput(
    { from: () => periodChain } as never,
    'company-1',
    { ...invoice, ...insertedHeader } as SupplierInvoice,
    items as SupplierInvoiceItem[],
    supplierType,
    supplierName,
  )
  return input!.lines
}

describe('commitPendingOperation: create_supplier_invoice_from_inbox for a non-VAT-registered company (feedback 708521)', () => {
  // An op staged before the staging fix, or a tampered one: the seller's
  // 2000 + 25 % as net plus VAT, for an ideell förening that can never
  // reclaim the 500.
  const netPlusVat = {
    ...(makePendingOp().params as Record<string, unknown>),
    supplier_invoice_number: '5571',
    subtotal: 2000,
    vat_amount: 500,
    total: 2500,
    items: [
      {
        line_number: 1,
        description: 'Båtplats',
        quantity: 1,
        unit: 'st',
        unit_price: 2000,
        line_total: 2000,
        account_number: '5010',
        vat_rate: 0.25,
        vat_amount: 500,
      },
    ],
  }

  function enqueueCommit(enqueue: ReturnType<typeof createQueuedMockSupabase>['enqueue'], vatRegistered: boolean) {
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' }, error: null })
    enqueue({ data: { id: 'supplier-1', name: 'Bryggleverantören AB', supplier_type: 'swedish_business' }, error: null })
    enqueue({ data: { accounting_method: 'accrual', vat_registered: vatRegistered }, error: null }) // company_settings
    enqueue({ data: 60, error: null }) // arrival number
    enqueue({ data: makeSupplierInvoice({ id: 'inv-nr', supplier_invoice_number: '5571' }), error: null })
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: null, error: null }) // dispatcher's commit update
  }

  it('writes one cost row of 2500 at 0 %, a 2500 payable and no 2641', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(makeJournalEntry({ id: 'je-nr' }))
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueueCommit(enqueue, false)

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({ params: netPlusVat }))

    expect(result.status).toBe('committed')
    const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    expect(row).toMatchObject({
      vat_treatment: 'standard_25',
      subtotal: 2500,
      vat_amount: 0,
      total: 2500,
      remaining_amount: 2500,
      subtotal_sek: 2500,
      vat_amount_sek: 0,
      total_sek: 2500,
    })
    const [itemRows] = findCall('supplier_invoice_items', 'insert') as [Array<Record<string, unknown>>]
    expect(itemRows).toHaveLength(1)
    expect(itemRows[0]).toMatchObject({ account_number: '5010', unit_price: 2500, line_total: 2500, vat_rate: 0, vat_amount: 0 })

    const lines = await postedLines(row)
    expect(lines.find((l) => l.account_number === '2641')).toBeUndefined()
    expect(lines.find((l) => l.account_number === '5010')?.debit_amount).toBe(2500)
    expect(lines.find((l) => l.account_number === '2440')?.credit_amount).toBe(2500)
  })

  it('leaves a VAT-registered company unchanged: 2000 cost, 500 on 2641, 2500 payable', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(makeJournalEntry({ id: 'je-reg' }))
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueueCommit(enqueue, true)

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({ params: netPlusVat }))

    expect(result.status).toBe('committed')
    const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    expect(row).toMatchObject({ subtotal: 2000, vat_amount: 500, total: 2500, remaining_amount: 2500 })
    const [itemRows] = findCall('supplier_invoice_items', 'insert') as [Array<Record<string, unknown>>]
    expect(itemRows[0]).toMatchObject({ unit_price: 2000, line_total: 2000, vat_rate: 0.25, vat_amount: 500 })

    const lines = await postedLines(row)
    expect(lines.find((l) => l.account_number === '2641')?.debit_amount).toBe(500)
    expect(lines.find((l) => l.account_number === '2440')?.credit_amount).toBe(2500)
  })
})

describe('commitPendingOperation: create_supplier_invoice_from_inbox carries a staged öresavrundning (feedback 753539)', () => {
  it('writes the 3740 row as staged, so 2440 is credited with the billed 444 192.00', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(makeJournalEntry({ id: 'je-ore' }))
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' }, error: null })
    enqueue({ data: { id: 'supplier-1', name: 'Grossisten AB', supplier_type: 'swedish_business' }, error: null })
    enqueue({ data: { accounting_method: 'accrual', vat_registered: true }, error: null }) // company_settings
    enqueue({ data: 61, error: null }) // arrival number
    enqueue({ data: makeSupplierInvoice({ id: 'inv-ore', supplier_invoice_number: '2026006' }), error: null })
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const line = { quantity: 1, unit: 'st', account_number: '4010' }
    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({
        params: {
          ...(makePendingOp().params as Record<string, unknown>),
          supplier_invoice_number: '2026006',
          // As the tool stages it now: 353 191.16 + 25 % and 2 702.96 at 0 %
          // come to 444 191.91; the 0.09 öresavrundning makes the billed total.
          subtotal: 355894.21,
          vat_amount: 88297.79,
          total: 444192,
          items: [
            { ...line, line_number: 1, description: 'Rad 1', unit_price: 353191.16, line_total: 353191.16, vat_rate: 0.25, vat_amount: 88297.79 },
            { ...line, line_number: 2, description: 'Rad 2', unit_price: 2702.96, line_total: 2702.96, vat_rate: 0, vat_amount: 0 },
            { ...line, line_number: 3, description: 'Öresavrundning', unit_price: 0.09, line_total: 0.09, account_number: '3740', vat_rate: 0, vat_amount: 0 },
          ],
        },
      }),
    )

    expect(result.status).toBe('committed')
    const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    expect(row).toMatchObject({ subtotal: 355894.21, vat_amount: 88297.79, total: 444192, remaining_amount: 444192 })
    const [itemRows] = findCall('supplier_invoice_items', 'insert') as [Array<Record<string, unknown>>]
    expect(itemRows[2]).toMatchObject({ account_number: '3740', line_total: 0.09, vat_rate: 0, vat_amount: 0 })

    const lines = await postedLines(row)
    expect(lines.find((l) => l.account_number === '3740')?.debit_amount).toBe(0.09)
    expect(lines.find((l) => l.account_number === '2641')?.debit_amount).toBe(88297.79)
    expect(lines.find((l) => l.account_number === '2440')?.credit_amount).toBe(444192)
  })
})

describe('commitPendingOperation: create_supplier_invoice_from_inbox never guesses an item account', () => {
  // Staging resolves every line's account and refuses a line without one, so
  // an item without a valid account here is a stale or tampered op. The
  // executor used to book it to 4000; it refuses it before an ankomstnummer
  // is drawn, under the rule the create routes hold (four digits).
  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['not four digits', '65400'],
    ['a number, not a string', 6530],
  ])('refuses an item whose account is %s, and registers nothing', async (_label, account) => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // dispatcher CAS claim
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const base = makePendingOp()
    const [item] = (base.params as { items: Array<Record<string, unknown>> }).items
    const { account_number: _drop, ...withoutAccount } = item
    const items = [account === undefined ? withoutAccount : { ...item, account_number: account }]
    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { ...base.params, items } }),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.code).toBe('SI_CREATE_ITEM_ACCOUNT_MISSING')
    expect(result.error).toMatch(/saknar konto/)
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(findCall('supplier_invoices', 'insert')).toBeUndefined()
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })
})

describe('commitPendingOperation: create_supplier_invoice_from_inbox refuses a header the lines do not add up to (feedback seq 983757)', () => {
  // The shape staged before the fix: a line printed incl. VAT staged as net
  // with 25 % added on top, next to the document's own subtotal and total.
  // The registration entry would credit 2440 with 1 840.78 against a billed
  // 1 488.00 and book 353.16 on 2641 where the invoice carries 282.52.
  const staleMismatch = {
    ...(makePendingOp().params as Record<string, unknown>),
    supplier_invoice_number: 'EL-2001',
    subtotal: 1205.1,
    vat_amount: 353.16,
    total: 1488,
    items: [
      { line_number: 1, description: 'Förbrukning', quantity: 1, unit: 'st', unit_price: 1412.62, line_total: 1412.62, account_number: '5020', vat_rate: 0.25, vat_amount: 353.16 },
      { line_number: 2, description: 'Avgift', quantity: 1, unit: 'st', unit_price: 75, line_total: 75, account_number: '6570', vat_rate: 0, vat_amount: 0 },
    ],
  }

  it('refuses a stale mismatched op with 400 SI_CREATE_TOTALS_MISMATCH before an ankomstnummer is drawn', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' }, error: null })
    enqueue({ data: { id: 'supplier-1', name: 'Nätbolaget AB', supplier_type: 'swedish_business' }, error: null })
    enqueue({ data: { accounting_method: 'accrual', vat_registered: true }, error: null }) // company_settings
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp({ params: staleMismatch }))

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.code).toBe('SI_CREATE_TOTALS_MISMATCH')
    expect(result.error).toMatch(/stämmer inte med fakturans totalbelopp/)
    expect(result.error).toContain('1840.78')
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(findCall('supplier_invoices', 'insert')).toBeUndefined()
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })

  it('commits the same invoice as the fixed staging stages it: lines read as gross plus öresavrundning, 2440 credited with the billed total', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(makeJournalEntry({ id: 'je-gross' }))
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' }, error: null })
    enqueue({ data: { id: 'supplier-1', name: 'Nätbolaget AB', supplier_type: 'swedish_business' }, error: null })
    enqueue({ data: { accounting_method: 'accrual', vat_registered: true }, error: null }) // company_settings
    enqueue({ data: 70, error: null }) // arrival number
    enqueue({ data: makeSupplierInvoice({ id: 'inv-gross', supplier_invoice_number: 'EL-2001' }), error: null })
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const [gross, fee] = staleMismatch.items
    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({
        params: {
          ...staleMismatch,
          subtotal: 1205.48,
          vat_amount: 282.52,
          items: [
            { ...gross, unit_price: 1130.1, line_total: 1130.1, vat_amount: 282.52 },
            fee,
            { line_number: 3, description: 'Öresavrundning', quantity: 1, unit: 'st', unit_price: 0.38, line_total: 0.38, account_number: '3740', vat_rate: 0, vat_amount: 0 },
          ],
        },
      }),
    )

    expect(result.status).toBe('committed')
    const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    expect(row).toMatchObject({ subtotal: 1205.48, vat_amount: 282.52, total: 1488, remaining_amount: 1488 })
    const lines = await postedLines(row)
    expect(lines.find((l) => l.account_number === '2641')?.debit_amount).toBe(282.52)
    expect(lines.find((l) => l.account_number === '3740')?.debit_amount).toBe(0.38)
    expect(lines.find((l) => l.account_number === '2440')?.credit_amount).toBe(1488)
  })

  it('lets per-line VAT rounding through, and the payable is what 2440 is credited: 120 lines of 9.98 at 25 % against the document total 1 497.00', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' }, error: null })
    enqueue({ data: { id: 'supplier-1', name: 'Grossisten AB', supplier_type: 'swedish_business' }, error: null })
    enqueue({ data: { accounting_method: 'cash', vat_registered: true }, error: null }) // cash: no JE
    enqueue({ data: 73, error: null }) // arrival number
    enqueue({ data: makeSupplierInvoice({ id: 'inv-many', supplier_invoice_number: 'EL-2001' }), error: null })
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const items = Array.from({ length: 120 }, (_, i) => ({
      line_number: i + 1, description: `Artikel ${i + 1}`, quantity: 1, unit: 'st',
      unit_price: 9.98, line_total: 9.98, account_number: '4010', vat_rate: 0.25, vat_amount: 2.5,
    }))
    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { ...staleMismatch, subtotal: 1197.6, vat_amount: 300, total: 1497, items } }),
    )

    expect(result.status).toBe('committed')
    const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    expect(row.total).toBe(1497.6)
  })

  it('leaves reverse charge on its own path: the header is rebuilt from the items, so no mismatch is possible', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValueOnce(makeJournalEntry({ id: 'je-rc' }))
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' }, error: null })
    enqueue({ data: { id: 'supplier-1', name: 'Utland Ltd', supplier_type: 'eu_business' }, error: null })
    enqueue({ data: { accounting_method: 'accrual', vat_registered: true }, error: null }) // company_settings
    enqueue({ data: 71, error: null }) // arrival number
    enqueue({ data: makeSupplierInvoice({ id: 'inv-rc-gate', supplier_invoice_number: 'EL-2001' }), error: null })
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // supplier_invoices update with JE id
    enqueue({ data: null, error: null }) // dispatcher's commit update

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { ...staleMismatch, vat_treatment: 'reverse_charge' } }),
    )

    expect(result.status).toBe('committed')
    const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    expect(row).toMatchObject({ subtotal: 1487.62, vat_amount: 0, total: 1487.62 })
  })
})

describe('commitPendingOperation: create_supplier_invoice_from_inbox writes the OCR (feedback seq 869949)', () => {
  function enqueueCashCommit(enqueue: ReturnType<typeof createQueuedMockSupabase>['enqueue']) {
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: { id: 'inbox-1', created_supplier_invoice_id: null, status: 'ready' }, error: null })
    enqueue({ data: { id: 'supplier-1', name: 'Acme AB', supplier_type: 'swedish_business' }, error: null })
    enqueue({ data: { accounting_method: 'cash' }, error: null }) // cash: no JE
    enqueue({ data: 72, error: null }) // arrival number
    enqueue({ data: makeSupplierInvoice({ id: 'inv-ocr', supplier_invoice_number: 'INV-100' }), error: null })
    enqueue({ data: null, error: null }) // supplier_invoice_items insert
    enqueue({ data: [{ id: 'inbox-1' }], error: null }) // invoice_inbox_items claim
    enqueue({ data: null, error: null }) // dispatcher's commit update
  }

  it('inserts the staged payment_reference, trimmed', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueueCashCommit(enqueue)
    const base = makePendingOp()

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({ params: { ...base.params, payment_reference: ' 4711000012345 ' } }),
    )

    expect(result.status).toBe('committed')
    const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    expect(row.payment_reference).toBe('4711000012345')
  })

  it('writes null for an op staged before the reference was carried', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueueCashCommit(enqueue)

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', makePendingOp())

    expect(result.status).toBe('committed')
    const [row] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    expect(row.payment_reference).toBeNull()
  })
})
