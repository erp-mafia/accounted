import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCalls, calls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
// Read in lib/payments/provider-handoffs.ts; no invoice here is with a payment provider unless a test says so.
const handoffs = vi.hoisted(() => ({
  loadOpenProviderHandoffs: vi.fn(async () => new Map<string, unknown>()),
  loadInvoiceTakingProviders: vi.fn(async () => [] as Array<{ connection_id: string; name: string }>),
  wasHandedToProvider: vi.fn(async () => false),
}))
vi.mock('@/lib/payments/provider-handoffs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/provider-handoffs')>()),
  ...handoffs,
}))

const unlinkedVerifikatMock = vi.hoisted(() => vi.fn(async () => new Map<string, unknown>()))
vi.mock('@/lib/invoices/unlinked-verifikat', () => ({ unlinkedVerifikat: unlinkedVerifikatMock }))

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

// The match-log lookup reads with the service client (most log rows carry no
// company_id, so RLS hides them from the session): a queue of its own, so a
// lookup through the session client would miss the row as it would in
// production.
const service = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => service.supabase,
}))

// The attest hold (paymentWaitsForAttest through readAttestHold), read for an
// unsettled invoice: its own reads are attest-hold's, not this route's.
const readAttestHoldMock = vi.fn()
vi.mock('@/lib/supplier-invoices/attest-hold', () => ({
  readAttestHold: (...args: unknown[]) => readAttestHoldMock(...args),
}))

import { DELETE, GET } from '../route'

describe('DELETE /api/supplier-invoices/[id]', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    service.reset()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase, error: null })
  })

  /** Every lookup before the delete finds nothing. */
  function enqueueNoBlockers() {
    enqueue({ data: null }) // supplier_invoice_payments
    enqueue({ data: null }) // accrual_schedules
    enqueue({ data: null }) // kontantmetod_cutoff_entries
    enqueue({ data: null }) // counterparty_setoffs
    enqueue({ data: null }) // supplier_payment_batch_items
    enqueue({ data: [] }) // payment_orders
    service.enqueue({ data: null }) // payment_match_log
    enqueue({ data: [] }) // journal_entries: no posted registration
    enqueue({ data: [] }) // journal_entries: no reversed one
  }

  const UNBOOKED = { status: 'overdue', registration_journal_entry_id: null, is_credit_note: false }

  function deleteRequest() {
    return DELETE(
      createMockRequest('/api/supplier-invoices/si-1', { method: 'DELETE' }),
      createMockRouteParams({ id: 'si-1' }),
    )
  }

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const response = await deleteRequest()
    expect(response.status).toBe(401)
  })

  it('returns 404 when the invoice does not exist', async () => {
    enqueue({ data: null, error: null })

    const response = await deleteRequest()
    expect(response.status).toBe(404)
  })

  it('blocks deletion of credit notes', async () => {
    enqueue({
      data: { status: 'registered', registration_journal_entry_id: null, is_credit_note: true },
    })

    const { status } = await parseJsonResponse(await deleteRequest())
    expect(status).toBe(400)
  })

  it('blocks deletion when a registration journal entry exists', async () => {
    enqueue({
      data: {
        status: 'registered',
        registration_journal_entry_id: 'je-1',
        is_credit_note: false,
      },
    })

    const response = await deleteRequest()
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { reason: string } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_DELETE_HAS_BOOKING')
    expect(body.error.details.reason).toBe('registration_journal_entry')
    // Items must NOT have been deleted (only the existence fetch ran).
    expect(mockSupabase.from).toHaveBeenCalledTimes(1)
  })

  it('blocks deletion when a payment row references the invoice', async () => {
    // Belt-and-braces: payments normally move the status past the deletable
    // list, but a payment row must block deletion regardless.
    enqueue({
      data: {
        status: 'overdue',
        registration_journal_entry_id: null,
        is_credit_note: false,
      },
    })
    enqueue({ data: { id: 'pay-1' } }) // supplier_invoice_payments lookup

    const response = await deleteRequest()
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { reason: string; paymentId: string } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_DELETE_HAS_BOOKING')
    expect(body.error.details.reason).toBe('payments')
    expect(body.error.details.paymentId).toBe('pay-1')
    // Only the existence fetch + payments lookup ran: no item deletion.
    expect(mockSupabase.from).toHaveBeenCalledTimes(2)
  })

  it('blocks deletion when an accrual schedule references the invoice', async () => {
    enqueue({
      data: {
        status: 'registered',
        registration_journal_entry_id: null,
        is_credit_note: false,
      },
    })
    enqueue({ data: null }) // supplier_invoice_payments lookup: none
    // accrual_schedules lookup finds a linked schedule (ON DELETE RESTRICT
    // would otherwise fail AFTER the items were already deleted).
    enqueue({ data: { id: 'sched-1' } })

    const response = await deleteRequest()
    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { reason: string; scheduleId: string } }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_DELETE_HAS_BOOKING')
    expect(body.error.details.reason).toBe('accrual_schedule')
    expect(body.error.details.scheduleId).toBe('sched-1')
    // Existence fetch + payments lookup + schedule lookup: no item deletion.
    expect(mockSupabase.from).toHaveBeenCalledTimes(3)
  })

  it('blocks deletion for a paid invoice', async () => {
    enqueue({
      data: { status: 'paid', registration_journal_entry_id: null, is_credit_note: false },
    })

    const { status } = await parseJsonResponse(await deleteRequest())
    expect(status).toBe(400)
  })

  it('refuses an invoice once carried over a year end, before anything is deleted', async () => {
    // Kontantmetoden: the storno of the year-end carry released the invoice's
    // link and kept the marker, whose key is ON DELETE RESTRICT. The drafts
    // used to go first and the invoice delete then fail.
    enqueue({ data: UNBOOKED })
    enqueue({ data: null }) // supplier_invoice_payments
    enqueue({ data: null }) // accrual_schedules
    enqueue({ data: { journal_entry_id: 'je-carry' } }) // kontantmetod_cutoff_entries

    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { reason: string; journalEntryId: string } }
    }>(await deleteRequest())

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_DELETE_HAS_BOOKING')
    expect(body.error.details).toEqual({ reason: 'kontantmetod_carry', journalEntryId: 'je-carry' })
    expect(findCalls('kontantmetod_cutoff_entries', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['supplier_invoice_id', 'si-1'],
    ])
    expect([...calls, ...service.calls].filter((c) => c.method === 'delete')).toEqual([])
  })

  it('refuses an invoice a set-off names, before anything is deleted', async () => {
    // The set-off row outlives its storno and is never deleted, so the
    // cascade from the invoice would be refused.
    enqueue({ data: UNBOOKED })
    enqueue({ data: null }) // supplier_invoice_payments
    enqueue({ data: null }) // accrual_schedules
    enqueue({ data: null }) // kontantmetod_cutoff_entries
    enqueue({ data: { id: 'setoff-1' } }) // counterparty_setoffs

    const { status, body } = await parseJsonResponse<{
      error: { code: string; details: { reason: string; setoffId: string } }
    }>(await deleteRequest())

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_DELETE_HAS_BOOKING')
    expect(body.error.details).toEqual({ reason: 'setoff', setoffId: 'setoff-1' })
    expect([...calls, ...service.calls].filter((c) => c.method === 'delete')).toEqual([])
  })

  it('fails closed when the carry or set-off lookup errors', async () => {
    enqueue({ data: UNBOOKED })
    enqueue({ data: null }) // supplier_invoice_payments
    enqueue({ data: null }) // accrual_schedules
    enqueue({ data: null, error: { message: 'timeout' } }) // kontantmetod_cutoff_entries
    expect((await parseJsonResponse(await deleteRequest())).status).toBe(500)
    expect([...calls, ...service.calls].filter((c) => c.method === 'delete')).toEqual([])

    reset()
    enqueue({ data: UNBOOKED })
    enqueue({ data: null }) // supplier_invoice_payments
    enqueue({ data: null }) // accrual_schedules
    enqueue({ data: null }) // kontantmetod_cutoff_entries
    enqueue({ data: null, error: { message: 'timeout' } }) // counterparty_setoffs
    expect((await parseJsonResponse(await deleteRequest())).status).toBe(500)
    expect([...calls, ...service.calls].filter((c) => c.method === 'delete')).toEqual([])
  })

  it('fails closed when the payment lookup errors', async () => {
    // A transient DB/RLS failure must block the delete rather than read as
    // "no payment exists".
    enqueue({
      data: { status: 'registered', registration_journal_entry_id: null, is_credit_note: false },
    })
    enqueue({ data: null, error: { message: 'permission denied' } })

    const { status } = await parseJsonResponse(await deleteRequest())
    expect(status).toBe(500)
    // Existence fetch + payments lookup only: no item deletion.
    expect(mockSupabase.from).toHaveBeenCalledTimes(2)
  })

  it('fails closed when the accrual-schedule lookup errors', async () => {
    enqueue({
      data: { status: 'registered', registration_journal_entry_id: null, is_credit_note: false },
    })
    enqueue({ data: null }) // supplier_invoice_payments lookup: none
    enqueue({ data: null, error: { message: 'permission denied' } })

    const { status } = await parseJsonResponse(await deleteRequest())
    expect(status).toBe(500)
    // Existence fetch + payments + schedule lookups: no item deletion.
    expect(mockSupabase.from).toHaveBeenCalledTimes(3)
  })

  it('refuses an invoice the payment match log names, before anything is deleted', async () => {
    // The bank matcher once suggested a bank row for it. The log is
    // append-only and its FK is ON DELETE SET NULL, which the log's trigger
    // refuses: the delete used to take the rows first and then fail, leaving
    // the invoice with its total and no rows.
    enqueue({ data: UNBOOKED })
    enqueue({ data: null }) // supplier_invoice_payments
    enqueue({ data: null }) // accrual_schedules
    enqueue({ data: null }) // kontantmetod_cutoff_entries
    enqueue({ data: null }) // counterparty_setoffs
    enqueue({ data: null }) // supplier_payment_batch_items
    enqueue({ data: [] }) // payment_orders
    service.enqueue({ data: { id: 'log-1' } }) // payment_match_log

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await deleteRequest())

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_DELETE_HAS_MATCH_HISTORY')
    expect(service.findCalls('payment_match_log', 'eq')).toEqual([['supplier_invoice_id', 'si-1']])
    expect([...calls, ...service.calls].filter((c) => c.method === 'delete')).toEqual([])
  })

  it('fails closed when the match-log lookup errors', async () => {
    enqueue({ data: UNBOOKED })
    enqueue({ data: null }) // supplier_invoice_payments
    enqueue({ data: null }) // accrual_schedules
    enqueue({ data: null }) // kontantmetod_cutoff_entries
    enqueue({ data: null }) // counterparty_setoffs
    enqueue({ data: null }) // supplier_payment_batch_items
    enqueue({ data: [] }) // payment_orders
    service.enqueue({ data: null, error: { message: 'timeout' } }) // payment_match_log

    const { status } = await parseJsonResponse(await deleteRequest())

    expect(status).toBe(500)
    expect([...calls, ...service.calls].filter((c) => c.method === 'delete')).toEqual([])
  })

  it('answers a log row written after the check with the same refusal, the invoice whole', async () => {
    enqueue({ data: UNBOOKED })
    enqueueNoBlockers()
    enqueue({ data: null, error: { code: 'P0001', message: 'Audit log entries cannot be modified or deleted' } })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await deleteRequest())

    expect(status).toBe(409)
    expect(body.error.code).toBe('SI_DELETE_HAS_MATCH_HISTORY')
    expect(findCalls('supplier_invoice_items', 'delete')).toEqual([])
  })

  // A failed registration can leave its verifikat posted and the invoice without
  // the link: deleting the invoice would orphan it.
  it('blocks deletion while a registration verifikat stands that the invoice does not name', async () => {
    enqueue({ data: UNBOOKED })
    for (let i = 0; i < 5; i++) enqueue({ data: null })
    enqueue({ data: [] }) // payment_orders
    service.enqueue({ data: null }) // payment_match_log
    enqueue({ data: [{ id: 'je-standing' }] })

    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await deleteRequest())

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_DELETE_HAS_BOOKING')
    expect(findCalls('supplier_invoices', 'delete')).toEqual([])
  })

  it('deletes an unbooked registered invoice', async () => {
    enqueue({
      data: {
        status: 'registered',
        registration_journal_entry_id: null,
        is_credit_note: false,
      },
    })
    enqueueNoBlockers()
    enqueue({ data: null }) // invoice delete

    const response = await deleteRequest()
    const { status, body } = await parseJsonResponse<{ success: boolean }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    // One statement: the rows go with the invoice (ON DELETE CASCADE).
    expect(findCalls('supplier_invoices', 'delete')).toHaveLength(1)
    expect(findCalls('supplier_invoice_items', 'delete')).toEqual([])
  })

  it('deletes an unbooked, unpaid overdue invoice', async () => {
    // The overdue cron flips unbooked invoices past due_date from
    // registered/approved to 'overdue'; a registered-only gate made them
    // permanently undeletable just by aging (support case 2026-07-26).
    enqueue({
      data: {
        status: 'overdue',
        registration_journal_entry_id: null,
        is_credit_note: false,
      },
    })
    enqueueNoBlockers()
    enqueue({ data: null }) // invoice delete

    const response = await deleteRequest()
    const { status, body } = await parseJsonResponse<{ success: boolean }>(response)

    expect(status).toBe(200)
    expect(body.success).toBe(true)
    // One statement: the rows go with the invoice (ON DELETE CASCADE).
    expect(findCalls('supplier_invoices', 'delete')).toHaveLength(1)
    expect(findCalls('supplier_invoice_items', 'delete')).toEqual([])
  })
})

describe('GET /api/supplier-invoices/[id]', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase, error: null })
    readAttestHoldMock.mockResolvedValue(() => false)
  })

  function getRequest(id: string) {
    return GET(
      createMockRequest(`/api/supplier-invoices/${id}`, { method: 'GET' }),
      createMockRouteParams({ id }),
    )
  }

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await getRequest('si-1')).status).toBe(401)
  })

  it('returns 404 when the invoice does not exist', async () => {
    enqueue({ data: null, error: { message: 'not found' } })
    expect((await getRequest('missing')).status).toBe(404)
  })

  it('hydrates the credited original of a credit note with a company-scoped lookup', async () => {
    // credited_invoice_id is a self-reference, and a PostgREST embed on it
    // resolved to the one-to-many side (an empty array), which the detail
    // page rendered as "Krediterar: Ankomst #" with no number.
    enqueue({
      data: { id: 'cn-1', is_credit_note: true, credited_invoice_id: 'si-orig', items: [], payments: [] },
      error: null,
    })
    enqueue({ data: { id: 'si-orig', supplier_invoice_number: '528285626420', arrival_number: 4 }, error: null })

    const { status, body } = await parseJsonResponse<{ data: { credited_original: unknown } }>(await getRequest('cn-1'))
    expect(status).toBe(200)
    expect(body.data.credited_original).toEqual({
      id: 'si-orig',
      supplier_invoice_number: '528285626420',
      arrival_number: 4,
    })
    const eqCalls = findCalls('supplier_invoices', 'eq')
    expect(eqCalls).toContainEqual(['id', 'si-orig'])
    expect(eqCalls.filter((c) => c[0] === 'company_id')).toHaveLength(2)
  })

  it('names the inbox item a credited invoice can be registered again from', async () => {
    enqueue({
      data: { id: 'si-1', status: 'credited', is_credit_note: false, credited_invoice_id: null, registration_journal_entry_id: null, items: [], payments: [] },
      error: null,
    })
    // Its credit stands: a live credit note, no verifikat needed (the original never reached the books).
    enqueue({ data: [{ credited_invoice_id: 'si-1', registration_journal_entry_id: null }], error: null })
    enqueue({ data: { id: 'item-1' }, error: null })

    const { status, body } = await parseJsonResponse<{ data: { register_again_inbox_item_id: string | null } }>(
      await getRequest('si-1'),
    )
    expect(status).toBe(200)
    expect(body.data.register_again_inbox_item_id).toBe('item-1')
    expect(findCalls('invoice_inbox_items', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['created_supplier_invoice_id', 'si-1'],
    ])
  })

  describe('the file the page shows as the invoice', () => {
    const paid = (over: Record<string, unknown>) => ({
      data: { id: 'si-1', status: 'paid', is_credit_note: false, credited_invoice_id: null, document_id: null,
        registration_journal_entry_id: 'je-reg', items: [], payments: [], ...over },
      error: null,
    })
    const underlag = async () => {
      const { status, body } = await parseJsonResponse<{ data: { underlag_document_id: string | null; document_id: string | null } }>(await getRequest('si-1'))
      expect(status).toBe(200)
      return body.data
    }

    it('is the one on its registration verifikat when the invoice has none of its own', async () => {
      enqueue(paid({}))
      enqueue({ data: [{ id: 'doc-reg', journal_entry_id: 'je-reg', is_current_version: true, created_at: '2026-12-01T08:00:00Z' }], error: null })
      expect(await underlag()).toMatchObject({ document_id: null, underlag_document_id: 'doc-reg' })
      expect(findCalls('document_attachments', 'eq')).toContainEqual(['company_id', 'company-1'])
    })

    it("is the invoice's own file, with no read of the verifikat", async () => {
      enqueue(paid({ document_id: 'doc-own' }))
      expect(await underlag()).toMatchObject({ underlag_document_id: 'doc-own' })
      expect(findCalls('document_attachments', 'select')).toEqual([])
    })

    it('is left out, and the page still opens, when the verifikat cannot be read', async () => {
      enqueue(paid({}))
      enqueue({ data: null, error: { message: 'statement timeout' } })
      expect(await underlag()).toMatchObject({ underlag_document_id: null })
    })
  })

  it('names none for a credit note, which never releases its document', async () => {
    enqueue({
      data: { id: 'cn-1', status: 'credited', is_credit_note: true, credited_invoice_id: null, items: [], payments: [] },
      error: null,
    })

    const { body } = await parseJsonResponse<{ data: { register_again_inbox_item_id: string | null } }>(await getRequest('cn-1'))
    expect(body.data.register_again_inbox_item_id).toBeNull()
    expect(findCalls('invoice_inbox_items', 'eq')).toEqual([])
  })

  it('leaves credited_original null on an ordinary invoice without a second query', async () => {
    enqueue({ data: { id: 'si-1', is_credit_note: false, credited_invoice_id: null, registration_journal_entry_id: 'je-1', items: [], payments: [] }, error: null })

    const { status, body } = await parseJsonResponse<{ data: { credited_original: unknown } }>(await getRequest('si-1'))
    expect(status).toBe(200)
    expect(body.data.credited_original).toBeNull()
    expect(findCalls('supplier_invoices', 'select')).toHaveLength(1)
  })

  it('says that a storno took the registration out of the books, so the page tells what Kreditera books first', async () => {
    enqueue({ data: { id: 'si-1', status: 'approved', is_credit_note: false, credited_invoice_id: null, registration_journal_entry_id: null, items: [], payments: [] }, error: null })
    enqueue({ data: [], error: null }) // no registration stands
    enqueue({ data: [{ id: 'je-1' }], error: null }) // one is reversed
    enqueue({ data: { id: 'je-1', status: 'reversed' }, error: null })
    enqueue({ data: [], error: null }) // and nothing corrects it

    const { body } = await parseJsonResponse<{ data: { registration_reversed: boolean } }>(await getRequest('si-1'))
    expect(body.data.registration_reversed).toBe(true)
  })

  it('says whether the attest policy holds an unsettled invoice back from payment, read strictly', async () => {
    // The payment file's attest_required (paymentWaitsForAttest): the page's
    // bank-app code waits for the same attest.
    enqueue({
      data: { id: 'si-1', status: 'overdue', approved_at: null, is_credit_note: false, credited_invoice_id: null, items: [], payments: [] },
      error: null,
    })
    readAttestHoldMock.mockResolvedValue((invoice: { approved_at: string | null }) => invoice.approved_at === null)

    const { status, body } = await parseJsonResponse<{ data: { waits_for_attest: boolean | null } }>(await getRequest('si-1'))
    expect(status).toBe(200)
    expect(body.data.waits_for_attest).toBe(true)
    expect(readAttestHoldMock).toHaveBeenCalledWith(mockSupabase, 'company-1', { strict: true })
  })

  it('answers null when the attest policy cannot be read, so the page offers no code', async () => {
    enqueue({
      data: { id: 'si-1', status: 'registered', approved_at: null, is_credit_note: false, credited_invoice_id: null, items: [], payments: [] },
      error: null,
    })
    readAttestHoldMock.mockRejectedValue(new Error('attest policy read failed'))

    const { status, body } = await parseJsonResponse<{ data: { waits_for_attest: boolean | null } }>(await getRequest('si-1'))
    expect(status).toBe(200)
    expect(body.data.waits_for_attest).toBeNull()
  })

  it.each([
    ['true when they do', () => unlinkedVerifikatMock.mockResolvedValueOnce(new Map([['si-1', {}]])), true],
    ['false when they do not', () => undefined, false],
    ['null when they cannot be read, so the page offers no code', () => unlinkedVerifikatMock.mockRejectedValueOnce(new Error('timeout')), null],
  ])('says whether the books hold a payment the invoice does not know of: %s', async (_label, books, expected) => {
    books()
    readAttestHoldMock.mockResolvedValue(() => false)
    enqueue({
      data: { id: 'si-1', status: 'registered', approved_at: null, is_credit_note: false, credited_invoice_id: null, items: [], payments: [] },
      error: null,
    })
    const { status, body } = await parseJsonResponse<{ data: { payment_already_booked: boolean | null } }>(await getRequest('si-1'))
    expect(status).toBe(200)
    expect(body.data.payment_already_booked).toBe(expected)
  })

  it('holds no settled invoice and reads no policy for it', async () => {
    enqueue({
      data: { id: 'si-1', status: 'paid', approved_at: null, is_credit_note: false, credited_invoice_id: null, items: [], payments: [] },
      error: null,
    })

    const { body } = await parseJsonResponse<{ data: { waits_for_attest: boolean | null } }>(await getRequest('si-1'))
    expect(body.data.waits_for_attest).toBe(false)
    expect(readAttestHoldMock).not.toHaveBeenCalled()
  })
})
