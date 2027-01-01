import { describe, it, expect, vi, beforeEach } from 'vitest'

// The pair guard (lib/operations/inbox-pair-guard.ts, tested there): here only that the door asks and obeys.
const refuseWhenPairBookedMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/operations/inbox-pair-guard', () => ({
  refuseWhenPairBooked: (...args: unknown[]) => refuseWhenPairBookedMock(...args),
}))

import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import {
  createQueuedMockSupabase,
  createRowsMockSupabase,
  createMockRequest,
  parseJsonResponse,
  makeInvoiceInboxItem,
  makeSupplier,
  makeCompanySettings,
  testRoutes,
} from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'
import { recordInboxDecision, snapshotInboxExtraction } from '@/lib/suggestion-log/inbox'

// suggestion_log records each inbox decision; its reads and writes are
// covered in lib/suggestion-log, not by this file's queued client.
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

vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({
  createSupplierInvoiceRegistrationEntry: vi.fn().mockResolvedValue({ id: 'je-1' }),
}))

// Riksbanken backs the server-side rate lookup the convert route now performs.
// Spread the real module so nothing else importing from it breaks.
const mockFetchExchangeRate = vi.fn()
vi.mock('@/lib/currency/riksbanken', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/currency/riksbanken')>('@/lib/currency/riksbanken')
  return { ...actual, fetchExchangeRate: (...args: unknown[]) => mockFetchExchangeRate(...args) }
})

// ── Helpers ──────────────────────────────────────────────────

function findRoute(method: string, path: string) {
  return testRoutes(invoiceInboxExtension).find(
    (r) => r.method === method && r.path === path
  )!
}

function buildCtx(supabase: unknown, overrides: Partial<ExtensionContext> = {}): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'invoice-inbox',
    supabase: supabase as ExtensionContext['supabase'],
    emit: vi.fn(),
    settings: { get: vi.fn(), set: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as ExtensionContext['log'],
    services: {},
    ...overrides,
  } as ExtensionContext
}

const SUPPLIER_UUID = '00000000-0000-4000-8000-000000000001'

const VALID_CONVERT_BODY = {
  supplier_id: SUPPLIER_UUID,
  supplier_invoice_number: 'F-2024-001',
  invoice_date: '2024-06-15',
  due_date: '2024-07-15',
  items: [
    { description: 'Konsulttjänster', amount: 10000, account_number: '6200', vat_rate: 0.25 },
  ],
}

// ── POST /items/:id/convert ──────────────────────────────────

describe('POST /items/:id/convert', () => {
  const route = findRoute('POST', '/items/:id/convert')

  it('returns 404 when item not found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    // No row is no data and no error; a failed read is not a miss.
    enqueue({ data: null, error: null })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY,
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)
    expect(status).toBe(404)
  })

  it('returns 409 when item already linked to a supplier invoice', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: makeInvoiceInboxItem({
        status: 'received',
        created_supplier_invoice_id: 'existing-1',
      }),
    })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY,
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)
    expect(status).toBe(409)
  })

  it('refuses to register an invoice whose receipt is booked already, naming that verifikat, before anything is written', async () => {
    refuseWhenPairBookedMock.mockResolvedValueOnce({
      ok: false,
      code: 'INBOX_ITEM_PAIR_ALREADY_BOOKED',
      details: { inbox_item_id: 'item-1', sibling_item_id: 'item-receipt', sibling_kind: 'receipt', journal_entry_id: 'je-66', voucher: 'A66', supplier_invoice_id: null },
      messageSv: 'Kvittot från samma köp är redan bokfört på verifikat A66. Lägg till det här underlaget där i stället, så bokförs köpet inte två gånger.',
      messageEn: 'The receipt from the same purchase is booked already on voucher A66. Add this document there instead, so the purchase is not booked twice.',
    })
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })
    const request = createMockRequest('/items/item-1/convert', { method: 'POST', body: VALID_CONVERT_BODY, searchParams: { _id: 'item-1' } })
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(await route.handler(request, buildCtx(supabase)))
    expect(status).toBe(409)
    expect(body.error.code).toBe('INBOX_ITEM_PAIR_ALREADY_BOOKED')
    expect(body.error.message).toContain('A66')
    expect(findCalls('supplier_invoices', 'insert')).toEqual([])
  })

  it('refuses a credit note with 409 INBOX_ITEM_IS_CREDIT_NOTE and the invoice it credits (issue #2980)', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: makeInvoiceInboxItem({
        status: 'received',
        matched_supplier_id: SUPPLIER_UUID,
        extracted_data: {
          documentKind: 'credit_note',
          supplier: { name: 'Konsult AB' },
          invoice: { invoiceNumber: 'K-1', invoiceDate: '2024-06-20', currency: 'SEK', creditedInvoiceNumber: 'F-2024-001' },
          totals: { subtotal: -10000, vatAmount: -2500, total: -12500 },
          lineItems: [],
        },
      }),
    })
    // The credit target pool: the supplier's invoices.
    enqueue({
      data: [
        {
          id: 'si-1',
          supplier_id: SUPPLIER_UUID,
          supplier_invoice_number: 'F-2024-001',
          arrival_number: 3,
          invoice_date: '2024-06-15',
          status: 'approved',
          currency: 'SEK',
          total: 12500,
          supplier: { name: 'Konsult AB' },
        },
      ],
    })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY,
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { credit_target: { status: string; invoice: { supplier_invoice_id: string } } } }
    }>(res)
    expect(status).toBe(409)
    expect(body.error.code).toBe('INBOX_ITEM_IS_CREDIT_NOTE')
    expect(body.error.details.credit_target).toMatchObject({ status: 'matched', invoice: { supplier_invoice_id: 'si-1' } })
    expect(findCall('supplier_invoices', 'insert')).toBeUndefined()
  })

  it('refuses a credit note registered on its own with amounts above zero: it would be a payable', async () => {
    const { supabase, enqueue, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueue({
      data: makeInvoiceInboxItem({ status: 'received', extracted_data: { documentKind: 'credit_note' } as never }),
    })
    enqueueMany([
      { data: [] }, // the supplier's invoices it could credit
      { data: [] }, // the supplier's registered credits
      { data: [] }, // the invoices with its number
      { data: makeSupplier({ id: SUPPLIER_UUID, supplier_type: 'swedish_business' }) },
      { data: makeCompanySettings({ accounting_method: 'accrual' }) },
    ])
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: { ...VALID_CONVERT_BODY, own_credit: true },
      searchParams: { _id: 'item-1' },
    })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await route.handler(request, buildCtx(supabase)))
    expect(status).toBe(422)
    expect(body.error.code).toBe('SI_OWN_CREDIT_NOT_NEGATIVE')
    expect(findCall('supplier_invoices', 'insert')).toBeUndefined()
  })

  it('registers a credit note on its own, below zero, when the editor says so', async () => {
    const { supabase, enqueue, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueue({
      data: makeInvoiceInboxItem({ status: 'received', extracted_data: { documentKind: 'credit_note' } as never }),
    })
    enqueueMany([
      { data: [] }, // the supplier's invoices it could credit
      { data: [] }, // the supplier's registered credits
      { data: [] }, // the invoices with its number
      { data: makeSupplier({ id: SUPPLIER_UUID, supplier_type: 'swedish_business' }) },
      { data: makeCompanySettings({ accounting_method: 'accrual' }) },
    ])
    supabase.rpc.mockImplementation(((name: string) =>
      Promise.resolve({ data: name === 'get_next_arrival_number' ? 42 : null, error: null })) as never)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: {
        ...VALID_CONVERT_BODY,
        own_credit: true,
        items: [{ description: 'Retur', amount: -10000, account_number: '6200', vat_rate: 0.25 }],
      },
      searchParams: { _id: 'item-1' },
    })
    await route.handler(request, buildCtx(supabase))
    expect(findCall('supplier_invoices', 'insert')?.[0]).toMatchObject({
      subtotal: -10000,
      vat_amount: -2500,
      total: -12500,
      remaining_amount: -12500,
    })
  })

  it('returns 400 when required fields missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: { items: [] },
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)
    expect(status).toBe(400)
  })

  it('returns 404 when supplier not found in company', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })
    // .maybeSingle(): no row is no data and no error.
    enqueue({ data: null, error: null })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY,
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)
    expect(status).toBe(404)
  })

  it('returns 409 (not 500) when the supplier invoice number already exists', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })
    enqueue({ data: makeSupplier({ id: SUPPLIER_UUID }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'accrual' }) })
    enqueue({ data: 42 })
    // Insert collides with idx_supplier_invoices_company_supplier_number.
    enqueue({
      data: null,
      error: {
        code: '23505',
        message:
          'duplicate key value violates unique constraint "idx_supplier_invoices_company_supplier_number"',
      },
    })
    // Lookup of the existing (non-credited) invoice for the conflict payload,
    // then the verifikat it is booked on.
    enqueue({
      data: [
        {
          id: 'existing-1',
          supplier_invoice_number: 'F-2024-001',
          status: 'paid',
          paid_at: '2026-10-28T09:12:00Z',
          remaining_amount: 0,
          registration_journal_entry_id: 'je-71',
          payment_journal_entry_id: null,
        },
      ],
    })
    enqueue({ data: { id: 'je-71', voucher_series: 'A', voucher_number: 71 } })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY,
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: Record<string, unknown> & { existing?: { id: string } } }
    }>(res)

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_CREATE_DUPLICATE_INVOICE_NUMBER')
    expect(body.error.details?.existing).toEqual({
      id: 'existing-1',
      supplier_invoice_number: 'F-2024-001',
      status: 'paid',
      credit_note_id: null,
      paid_at: '2026-10-28T09:12:00Z',
      remaining_amount: 0,
      voucher: { journal_entry_id: 'je-71', label: 'A71' },
    })
    // Data minimisation: the raw request body must NOT be echoed back into the
    // error envelope: only the server-authoritative `existing` row.
    expect(body.error.details).not.toHaveProperty('supplierId')
    expect(body.error.details).not.toHaveProperty('supplierInvoiceNumber')
  })

  it('successfully converts inbox item to supplier invoice', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const inboxItem = makeInvoiceInboxItem({ status: 'received', document_id: 'doc-1' })
    const supplier = makeSupplier({ id: 'supplier-1' })
    const createdInvoice = {
      id: 'invoice-1',
      user_id: 'user-1',
      company_id: 'company-1',
      supplier_id: SUPPLIER_UUID,
      arrival_number: 42,
      supplier_invoice_number: 'F-2024-001',
      total: 12500,
      status: 'registered',
    }

    enqueue({ data: inboxItem })
    enqueue({ data: supplier })
    enqueue({ data: makeCompanySettings({ accounting_method: 'cash' }) })
    enqueue({ data: 42 })
    enqueue({ data: createdInvoice })
    enqueue({ data: null, error: null })
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY,
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status, body } = await parseJsonResponse<{ data: { id: string; inbox_item_id: string } }>(res)

    expect(status).toBe(200)
    expect(body.data.id).toBe('invoice-1')
    expect(body.data.inbox_item_id).toBe('item-1')
    // The model's reading is taken before the invoice is written, and the
    // registration is recorded against it afterwards.
    expect(vi.mocked(snapshotInboxExtraction).mock.invocationCallOrder[0]).toBeLessThan(
      supabase.rpc.mock.invocationCallOrder[0],
    )
    expect(vi.mocked(recordInboxDecision)).toHaveBeenCalledWith(
      expect.objectContaining({ inboxItemId: inboxItem.id, documentId: 'doc-1' }),
      expect.objectContaining({
        supplier_invoice_id: 'invoice-1',
        fields: expect.objectContaining({ invoice_number: 'F-2024-001', invoice_date: VALID_CONVERT_BODY.invoice_date }),
      }),
      'user-1',
      [{ id: 'already_booked', result: 'pass', detail: null }, { id: 'payee_alert', result: 'pass', detail: null }],
    )
  })

  it('defaults the supplier invoice notes to the rendered WhatsApp channel context', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: makeInvoiceInboxItem({
        status: 'received',
        document_id: 'doc-1',
        source: 'whatsapp',
        channel_context: { channel: 'whatsapp', user_note: 'Serverlicens för Q3' },
      }),
    })
    enqueue({ data: makeSupplier({ id: 'supplier-1' }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'cash' }) })
    enqueue({ data: 42 })
    enqueue({ data: { id: 'invoice-1', status: 'registered' } })
    enqueue({ data: null, error: null })
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY, // no notes field
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)

    expect(status).toBe(200)
    const insertArgs = findCall('supplier_invoices', 'insert')
    expect(insertArgs?.[0]).toMatchObject({ notes: 'Serverlicens för Q3' })
  })

  // Same rule as book-direct: an explicit '' is the caller clearing the field,
  // not "no opinion", so the chat context must not be written back in.
  it('honors an explicitly cleared notes field on convert', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: makeInvoiceInboxItem({
        status: 'received',
        source: 'whatsapp',
        channel_context: { channel: 'whatsapp', user_note: 'Från chatten' },
      }),
    })
    enqueue({ data: makeSupplier({ id: 'supplier-1' }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'cash' }) })
    enqueue({ data: 42 })
    enqueue({ data: { id: 'invoice-1', status: 'registered' } })
    enqueue({ data: null, error: null })
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: { ...VALID_CONVERT_BODY, notes: '' },
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)

    expect(status).toBe(200)
    const insertArgs = findCall('supplier_invoices', 'insert')
    expect(insertArgs?.[0]).toMatchObject({ notes: null })
  })

  // The convert form never shows the chat context, so an unreviewed photo
  // caption must not ride along onto the leverantörsfaktura either.
  it('never defaults an unreviewed caption onto the supplier invoice', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: makeInvoiceInboxItem({
        status: 'received',
        source: 'whatsapp',
        channel_context: { channel: 'whatsapp', caption: 'lunch med Anna, hon bjöd tillbaka' },
      }),
    })
    enqueue({ data: makeSupplier({ id: 'supplier-1' }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'cash' }) })
    enqueue({ data: 42 })
    enqueue({ data: { id: 'invoice-1', status: 'registered' } })
    enqueue({ data: null, error: null })
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY, // no notes field
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)

    expect(status).toBe(200)
    const insertArgs = findCall('supplier_invoices', 'insert')
    expect(insertArgs?.[0]).toMatchObject({ notes: null })
  })

  it('keeps caller-supplied notes over the channel context on convert', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: makeInvoiceInboxItem({
        status: 'received',
        source: 'whatsapp',
        channel_context: { channel: 'whatsapp', user_note: 'Från chatten' },
      }),
    })
    enqueue({ data: makeSupplier({ id: 'supplier-1' }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'cash' }) })
    enqueue({ data: 42 })
    enqueue({ data: { id: 'invoice-1', status: 'registered' } })
    enqueue({ data: null, error: null })
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: { ...VALID_CONVERT_BODY, notes: 'Egen anteckning' },
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)

    expect(status).toBe(200)
    const insertArgs = findCall('supplier_invoices', 'insert')
    expect(insertArgs?.[0]).toMatchObject({ notes: 'Egen anteckning' })
  })

  it('emits supplier_invoice.registered and supplier_invoice.confirmed events', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })
    enqueue({ data: makeSupplier({ id: SUPPLIER_UUID }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'cash' }) })
    enqueue({ data: 42 })
    enqueue({ data: { id: 'invoice-1', status: 'registered' } })
    enqueue({ data: null, error: null })
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY,
      searchParams: { _id: 'item-1' },
    })
    await route.handler(request, ctx)

    const emitCalls = (ctx.emit as ReturnType<typeof vi.fn>).mock.calls
    expect(emitCalls.length).toBe(2)
    expect(emitCalls[0][0].type).toBe('supplier_invoice.registered')
    expect(emitCalls[1][0].type).toBe('supplier_invoice.confirmed')
  })

  it('creates registration journal entry when accounting method is accrual', async () => {
    const { createSupplierInvoiceRegistrationEntry } = await import('@/lib/bookkeeping/supplier-invoice-entries')

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })
    enqueue({ data: makeSupplier({ id: SUPPLIER_UUID }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'accrual' }) })
    enqueue({ data: 42 })
    enqueue({ data: { id: 'invoice-1', status: 'registered' } })
    enqueue({ data: null, error: null })
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice
    enqueue({ data: null, error: null })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY,
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status, body } = await parseJsonResponse<{ data: { registration_journal_entry_id: string } }>(res)

    expect(status).toBe(200)
    expect(body.data.registration_journal_entry_id).toBe('je-1')
    expect(createSupplierInvoiceRegistrationEntry).toHaveBeenCalled()
  })

  // The "Skapa leverantörsfaktura" form (and a converted Peppol e-invoice)
  // posts default_dimensions and per-line bags: they used to be parsed,
  // answered with a 200 and dropped, leaving the verifikat and the later
  // payment untagged.
  it('carries default_dimensions onto the invoice and each line\'s bag onto its item and the registration verifikat', async () => {
    const { createSupplierInvoiceRegistrationEntry } = await import('@/lib/bookkeeping/supplier-invoice-entries')

    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })
    enqueue({ data: makeSupplier({ id: SUPPLIER_UUID }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'accrual' }) })
    enqueue({ data: 42 })
    enqueue({ data: { id: 'invoice-1', status: 'registered', default_dimensions: { '1': 'KS01', '6': 'P001' } } })
    enqueue({ data: null, error: null })
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: {
        ...VALID_CONVERT_BODY,
        default_dimensions: { '1': 'KS01', '6': 'P001' },
        items: [
          { description: 'Konsulttjänster', amount: 8000, account_number: '6200', vat_rate: 0.25, dimensions: { '6': 'P002', '20': 'KUND42' } },
          { description: 'Material', amount: 2000, account_number: '4010', vat_rate: 0.25 },
        ],
      },
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)

    expect(status).toBe(200)
    expect(findCall('supplier_invoices', 'insert')?.[0]).toMatchObject({
      default_dimensions: { '1': 'KS01', '6': 'P001' },
    })
    const itemRows = findCall('supplier_invoice_items', 'insert')?.[0] as Array<{
      account_number: string
      dimensions: Record<string, string>
    }>
    expect(itemRows.map((row) => [row.account_number, row.dimensions])).toEqual([
      ['6200', { '6': 'P002', '20': 'KUND42' }],
      ['4010', {}],
    ])
    const registered = vi.mocked(createSupplierInvoiceRegistrationEntry).mock.calls.at(-1)!
    const bookedItems = registered[4] as Array<{ account_number: string; dimensions: Record<string, string> }>
    expect(bookedItems.map((row) => row.dimensions)).toEqual([{ '6': 'P002', '20': 'KUND42' }, {}])
  })

  it('refuses a malformed dimensions bag with 400 before anything is written', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: { ...VALID_CONVERT_BODY, default_dimensions: { projekt: 'P001' } },
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)

    expect(status).toBe(400)
    expect(findCall('supplier_invoices', 'insert')).toBeUndefined()
  })
})

// ── Exchange rate + SEK amounts on convert ───────────────────
// The queued Supabase mock is a bare Proxy, so the insert payload has to be
// recorded to be asserted: the route echoes back the enqueued fixture row.

type InsertRecord = { table: string; payload: Record<string, unknown> }

function wrapCapturing(chain: unknown, table: string, sink: InsertRecord[]): unknown {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        const inner = (chain as Record<string | symbol, unknown>)[prop as string]
        if (prop === 'then') return inner
        return (...args: unknown[]) => {
          if (
            prop === 'insert' &&
            args[0] &&
            typeof args[0] === 'object' &&
            !Array.isArray(args[0])
          ) {
            sink.push({ table, payload: args[0] as Record<string, unknown> })
          }
          return wrapCapturing((inner as (...a: unknown[]) => unknown)(...args), table, sink)
        }
      },
    },
  )
}

describe('POST /items/:id/convert: exchange rate + SEK amounts', () => {
  const route = findRoute('POST', '/items/:id/convert')

  beforeEach(() => {
    mockFetchExchangeRate.mockReset()
  })

  /**
   * Queued mock with insert capture, wired for the convert happy path:
   * inbox item → supplier → company_settings → arrival number → invoice
   * insert → items insert → inbox item claim.
   */
  function setup() {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const captured: InsertRecord[] = []
    const baseFrom = supabase.from.getMockImplementation() as (...a: unknown[]) => unknown
    supabase.from.mockImplementation((table: string) =>
      wrapCapturing(baseFrom(table), table, captured),
    )
    return { supabase, enqueue, captured }
  }

  function enqueueHappyPath(enqueue: (r: { data?: unknown; error?: unknown }) => void) {
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })
    enqueue({ data: makeSupplier({ id: SUPPLIER_UUID }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'cash' }) })
    enqueue({ data: 42 })
    enqueue({ data: { id: 'invoice-fx', status: 'registered' } })
    enqueue({ data: [], error: null })
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice
  }

  function request(overrides: Record<string, unknown> = {}) {
    return createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: { ...VALID_CONVERT_BODY, ...overrides },
      searchParams: { _id: 'item-1' },
    })
  }

  const siInsert = (captured: InsertRecord[]) =>
    captured.find((c) => c.table === 'supplier_invoices')?.payload

  it('populates total_sek for a SEK invoice and never asks for a rate', async () => {
    const { supabase, enqueue, captured } = setup()
    enqueueHappyPath(enqueue)

    const res = await route.handler(request(), buildCtx(supabase))
    const { status } = await parseJsonResponse(res)

    expect(status).toBe(200)
    const payload = siInsert(captured)
    expect(payload).toBeDefined()
    // 10 000 + 25 % = 12 500. total_sek used to stay NULL because the writer
    // gated it on an exchange rate, which a SEK invoice never has.
    expect(payload!.subtotal_sek).toBe(10000)
    expect(payload!.vat_amount_sek).toBe(2500)
    expect(payload!.total_sek).toBe(12500)
    expect(payload!.total_sek).toBe(payload!.total)
    expect(payload!.exchange_rate).toBeNull()
    expect(payload!.exchange_rate_date).toBeNull()
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
  })

  it('honours a caller-supplied rate on a foreign invoice', async () => {
    const { supabase, enqueue, captured } = setup()
    enqueueHappyPath(enqueue)

    const res = await route.handler(
      request({ currency: 'EUR', exchange_rate: 11.5 }),
      buildCtx(supabase),
    )
    const { status } = await parseJsonResponse(res)

    expect(status).toBe(200)
    const payload = siInsert(captured)
    expect(payload!.currency).toBe('EUR')
    expect(payload!.exchange_rate).toBe(11.5)
    expect(payload!.total_sek).toBe(143750)
    expect(mockFetchExchangeRate).not.toHaveBeenCalled()
  })

  it('fetches the invoice-date rate when the extracted invoice carries none', async () => {
    const { supabase, enqueue, captured } = setup()
    enqueueHappyPath(enqueue)
    mockFetchExchangeRate.mockResolvedValue({ currency: 'EUR', rate: 11.2, date: '2024-06-14' })

    const res = await route.handler(request({ currency: 'EUR' }), buildCtx(supabase))
    const { status } = await parseJsonResponse(res)

    expect(status).toBe(200)
    expect(mockFetchExchangeRate).toHaveBeenCalledTimes(1)
    const [currencyArg, dateArg, clientArg] = mockFetchExchangeRate.mock.calls[0]
    expect(currencyArg).toBe('EUR')
    expect((dateArg as Date).toISOString().slice(0, 10)).toBe('2024-06-15')
    // The supabase client must reach fetchExchangeRate or the shared
    // exchange_rates cache is never consulted.
    expect(clientArg).toBe(supabase)

    const payload = siInsert(captured)
    expect(payload!.exchange_rate).toBe(11.2)
    expect(payload!.exchange_rate_date).toBe('2024-06-14')
    expect(payload!.total_sek).toBe(140000)
  })

  it('refuses the conversion with SI_FX_RATE_MISSING when no rate can be resolved', async () => {
    const { supabase, enqueue, captured } = setup()
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })
    enqueue({ data: makeSupplier({ id: SUPPLIER_UUID }) })
    // The settings row is read (and must be readable, #58) before the rate.
    enqueue({ data: makeCompanySettings({ accounting_method: 'cash' }) })
    mockFetchExchangeRate.mockResolvedValue(null)

    const res = await route.handler(request({ currency: 'USD' }), buildCtx(supabase))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details?: { currency?: string } }
    }>(res)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_FX_RATE_MISSING')
    expect(body.error.details?.currency).toBe('USD')
    // Nothing written, no ankomstnummer burned: the inbox item stays
    // convertible once a rate is available or typed in.
    expect(siInsert(captured)).toBeUndefined()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})

// ── DELETE /items/:id ────────────────────────────────────────

describe('DELETE /items/:id', () => {
  const route = findRoute('DELETE', '/items/:id')

  it('returns 404 when item not found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1', {
      method: 'DELETE',
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)
    expect(status).toBe(404)
  })

  it('returns 409 when item is linked to a supplier invoice', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'item-1', created_supplier_invoice_id: 'inv-1' } })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1', {
      method: 'DELETE',
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status } = await parseJsonResponse(res)
    expect(status).toBe(409)
  })

  it('deletes a free-standing inbox item', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'item-1', created_supplier_invoice_id: null } })
    enqueue({ data: null, error: null })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1', {
      method: 'DELETE',
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status, body } = await parseJsonResponse<{ data: { deleted: boolean } }>(res)
    expect(status).toBe(200)
    expect(body.data.deleted).toBe(true)
  })
})

describe('POST /items/:id/convert honours defer_invoice_booking (#967)', () => {
  const route = findRoute('POST', '/items/:id/convert')

  it('registers WITHOUT the registration JE when the company defers booking', async () => {
    const { createSupplierInvoiceRegistrationEntry } = await import('@/lib/bookkeeping/supplier-invoice-entries')
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockClear()

    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })
    enqueue({ data: makeSupplier({ id: SUPPLIER_UUID }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'accrual', defer_invoice_booking: true }) })
    enqueue({ data: 42 })
    enqueue({ data: { id: 'invoice-1', status: 'registered' } })
    enqueue({ data: null, error: null })
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice
    enqueue({ data: null, error: null })

    const ctx = buildCtx(supabase)
    const request = createMockRequest('/items/item-1/convert', {
      method: 'POST',
      body: VALID_CONVERT_BODY,
      searchParams: { _id: 'item-1' },
    })
    const res = await route.handler(request, ctx)
    const { status, body } = await parseJsonResponse<{ data: { registration_journal_entry_id: string | null } }>(res)

    expect(status).toBe(200)
    expect(body.data.registration_journal_entry_id).toBeNull()
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })
})

// ── GET /items/:id/credit-target ─────────────────────────────

describe('GET /items/:id/credit-target', () => {
  const route = findRoute('GET', '/items/:id/credit-target')

  it('returns 404 for an unknown item', async () => {
    const request = createMockRequest('/items/item-1/credit-target', { searchParams: { _id: 'item-1' } })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    expect((await route.handler(request, buildCtx(supabase))).status).toBe(404)
  })

  it('answers is_credit_note false for a supplier invoice, without looking for a target', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({
      data: {
        id: 'item-1',
        kind_hint: null,
        matched_supplier_id: null,
        document_id: null,
        extracted_data: { documentKind: 'supplier_invoice', totals: { total: 100, subtotal: 80, vatAmount: 20 } },
      },
    })
    const request = createMockRequest('/items/item-1/credit-target', { searchParams: { _id: 'item-1' } })
    const { status, body } = await parseJsonResponse<{ data: { is_credit_note: boolean; credit_target: null } }>(
      await route.handler(request, buildCtx(supabase)),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ is_credit_note: false, credit_target: null })
    expect(findCall('supplier_invoices', 'select')).toBeUndefined()
  })

  it('names the invoice a credit note credits, and flags a partial one', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: {
        id: 'item-1',
        kind_hint: null,
        matched_supplier_id: SUPPLIER_UUID,
        document_id: null,
        extracted_data: {
          documentKind: 'credit_note',
          invoice: { currency: 'SEK', creditedInvoiceNumber: 'F-2024-001' },
          totals: { total: -2500 },
        },
      },
    })
    enqueue({
      data: [
        {
          id: 'si-1',
          supplier_id: SUPPLIER_UUID,
          supplier_invoice_number: 'F-2024-001',
          arrival_number: 3,
          invoice_date: '2024-06-15',
          status: 'approved',
          currency: 'SEK',
          total: 12500,
          supplier: { name: 'Konsult AB' },
        },
      ],
    })
    const request = createMockRequest('/items/item-1/credit-target', { searchParams: { _id: 'item-1' } })
    const { status, body } = await parseJsonResponse<{
      data: { is_credit_note: boolean; credit_target: { status: string; credit_total: number } }
    }>(await route.handler(request, buildCtx(supabase)))
    expect(status).toBe(200)
    expect(body.data.is_credit_note).toBe(true)
    expect(body.data.credit_target).toMatchObject({ status: 'partial', credit_total: 2500 })
  })

  it('names a registered credit of the same amount, when the credit note may be registered on its own', async () => {
    const answer = async (rows: Array<Record<string, unknown>>, matchedSupplierId: string | null = SUPPLIER_UUID) => {
      const { supabase } = createRowsMockSupabase({
        suppliers: [{ id: SUPPLIER_UUID, company_id: 'company-1', name: 'Konsult AB', org_number: '556677-8899', vat_number: null }],
        invoice_inbox_items: [
          {
            id: 'item-1',
            company_id: 'company-1',
            kind_hint: null,
            matched_supplier_id: matchedSupplierId,
            document_id: null,
            extracted_data: {
              documentKind: 'credit_note',
              supplier: { name: 'Konsult AB', orgNumber: '5566778899' },
              invoice: { invoiceNumber: 'K-778', currency: 'SEK' },
              totals: { total: 2500 },
            },
          },
        ],
        company_settings: [{ company_id: 'company-1', accounting_method: 'accrual', defer_invoice_booking: false }],
        supplier_invoices: rows.map((row) => ({ company_id: 'company-1', supplier_id: SUPPLIER_UUID, currency: 'SEK', invoice_date: '2024-06-15', ...row })),
      })
      const request = createMockRequest('/items/item-1/credit-target', { searchParams: { _id: 'item-1' } })
      return (await parseJsonResponse<{ data: Record<string, unknown> }>(await route.handler(request, buildCtx(supabase as never)))).body.data
    }
    const credited = { id: 'kf-1', supplier_invoice_number: 'KREDIT-10234', status: 'credited', is_credit_note: true, total: 2500 }
    expect(await answer([credited])).toMatchObject({ registers_own: true, registered_credit: { id: 'kf-1', invoice_date: '2024-06-15' } })
    expect(await answer([{ ...credited, total: 900 }])).toMatchObject({ registers_own: true, registered_credit: null })
    // The supplier is read off the document when the item has none, also one with nothing left to credit.
    expect(await answer([credited], null)).toMatchObject({ credit_target: { candidates: [] }, registered_credit: { id: 'kf-1' } })
  })
})

// ── Non-VAT-registered company (feedback seq 708521) ─────────

describe('POST /items/:id/convert for a non-VAT-registered company (feedback 708521)', () => {
  const route = findRoute('POST', '/items/:id/convert')

  // A supplier invoice as a caller that does not fold it sends it: 2000
  // excluding VAT at 25 %.
  const netAt25 = {
    ...VALID_CONVERT_BODY,
    items: [{ description: 'Båtplats', amount: 2000, account_number: '5010', vat_rate: 0.25 }],
  }

  async function convertAs(vatRegistered: boolean, body: Record<string, unknown> = netAt25) {
    const entries = await import('@/lib/bookkeeping/supplier-invoice-entries')
    vi.mocked(entries.createSupplierInvoiceRegistrationEntry).mockClear()
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: makeInvoiceInboxItem({ status: 'received' }) })
    enqueue({ data: makeSupplier({ id: SUPPLIER_UUID }) })
    enqueue({ data: makeCompanySettings({ accounting_method: 'accrual', vat_registered: vatRegistered }) })
    enqueue({ data: 42 })
    enqueue({ data: { id: 'invoice-1', status: 'registered' } })
    enqueue({ data: null, error: null }) // items insert
    enqueue({ data: [{ id: 'item-1' }] }) // the inbox item claimed for the invoice
    enqueue({ data: null, error: null }) // registration JE id on the invoice

    const request = createMockRequest('/items/item-1/convert', { method: 'POST', body, searchParams: { _id: 'item-1' } })
    const { status } = await parseJsonResponse(await route.handler(request, buildCtx(supabase)))
    const [invoiceRow] = findCall('supplier_invoices', 'insert') as [Record<string, unknown>]
    const [itemRows] = findCall('supplier_invoice_items', 'insert') as [Array<Record<string, unknown>>]

    // The verifikat the real generator builds from the rows handed to it.
    const [, , , invoice, items, supplierType] = vi.mocked(entries.createSupplierInvoiceRegistrationEntry).mock.calls[0]
    const { buildSupplierInvoiceRegistrationEntryInput } = await vi.importActual<
      typeof import('@/lib/bookkeeping/supplier-invoice-entries')
    >('@/lib/bookkeeping/supplier-invoice-entries')
    const periodChain: unknown = new Proxy(
      {},
      {
        get: (_t, prop) =>
          prop === 'then'
            ? (resolve: (v: unknown) => void) => resolve({ data: [{ id: 'period-1' }], error: null })
            : () => periodChain,
      },
    )
    const entry = await buildSupplierInvoiceRegistrationEntryInput(
      { from: () => periodChain } as never,
      'company-1',
      { ...invoice, ...invoiceRow },
      items,
      supplierType,
    )
    return { status, invoiceRow, itemRows, lines: entry!.lines }
  }

  it('books the seller VAT as cost: one row of 2500 at 0 %, a 2500 payable, no 2641', async () => {
    const { status, invoiceRow, itemRows, lines } = await convertAs(false)

    expect(status).toBe(200)
    expect(invoiceRow).toMatchObject({ subtotal: 2500, vat_amount: 0, total: 2500, remaining_amount: 2500, total_sek: 2500 })
    expect(itemRows).toHaveLength(1)
    expect(itemRows[0]).toMatchObject({ account_number: '5010', quantity: 1, unit_price: 2500, line_total: 2500, vat_rate: 0, vat_amount: 0 })
    expect(lines.find((l) => l.account_number === '2641')).toBeUndefined()
    expect(lines.find((l) => l.account_number === '5010')?.debit_amount).toBe(2500)
    expect(lines.find((l) => l.account_number === '2440')?.credit_amount).toBe(2500)
  })

  it('leaves the editor\'s already folded request as it is', async () => {
    const folded = {
      ...VALID_CONVERT_BODY,
      vat_treatment: 'exempt',
      items: [{ description: 'Båtplats', amount: 2500, account_number: '5010', vat_rate: 0 }],
    }
    const { invoiceRow, itemRows, lines } = await convertAs(false, folded)

    expect(invoiceRow).toMatchObject({ subtotal: 2500, vat_amount: 0, total: 2500 })
    expect(itemRows[0]).toMatchObject({ line_total: 2500, vat_rate: 0, vat_amount: 0 })
    expect(lines.find((l) => l.account_number === '2440')?.credit_amount).toBe(2500)
  })

  it('leaves a VAT-registered company unchanged: 2000 cost, 500 on 2641, 2500 payable', async () => {
    const { status, invoiceRow, itemRows, lines } = await convertAs(true)

    expect(status).toBe(200)
    expect(invoiceRow).toMatchObject({ subtotal: 2000, vat_amount: 500, total: 2500, remaining_amount: 2500 })
    expect(itemRows[0]).toMatchObject({ unit_price: 2000, line_total: 2000, vat_rate: 0.25, vat_amount: 500 })
    expect(lines.find((l) => l.account_number === '2641')?.debit_amount).toBe(500)
    expect(lines.find((l) => l.account_number === '2440')?.credit_amount).toBe(2500)
  })
})
