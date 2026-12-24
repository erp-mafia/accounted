import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeSupplierInvoice,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

const mockReverseEntry = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  reverseEntry: (...args: unknown[]) => mockReverseEntry(...args),
}))

import { CannotReverseNonPostedError, EntryAlreadyReversedError } from '@/lib/bookkeeping/errors'

import { eventBus } from '@/lib/events'
import { getErrorMessage } from '@/lib/errors/get-error-message'

import { POST } from '../route'

/** The chain walk's reads (liveEntryOf) of a verifikat that stands: posted, with no storno. */
function enqueueStanding(id: string) {
  enqueue({ data: { id, status: 'posted' }, error: null })
  enqueue({ data: [], error: null })
}

/** The same of a reversed one, and what corrects it. */
function enqueueReversed(id: string, corrections: Array<{ id: string }> = []) {
  enqueue({ data: { id, status: 'reversed' }, error: null })
  enqueue({ data: corrections, error: null })
}

describe('POST /api/supplier-invoices/[id]/uncredit', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    eventBus.clear()
    requireAuthMock.mockResolvedValue({ user: mockUser, supabase: mockSupabase, error: null })
  })

  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase: mockSupabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const request = createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('returns 404 when original invoice not found', async () => {
    enqueue({ data: null, error: null })

    const request = createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(response)

    expect(status).toBe(404)
    // Failures now answer the structured envelope (shared service, lib/supplier-invoices/manage.ts).
    expect(body.error.code).toBe('SI_NOT_FOUND')
  })

  it('idempotently returns 200 when invoice is not credited', async () => {
    const original = makeSupplierInvoice({ id: 'inv-1', status: 'approved', payments: [] })
    enqueue({ data: original, error: null })

    const request = createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ data: { status: string } }>(response)

    expect(status).toBe(200)
    expect(body.data.status).toBe('approved')
    expect(mockReverseEntry).not.toHaveBeenCalled()
  })

  it("refuses a credit note's own id with 400 SI_UNCREDIT_CREDIT_NOTE, in Swedish, and writes nothing", async () => {
    // The credit note as Kreditera writes it: 'credited', like its original.
    const creditNote = makeSupplierInvoice({
      id: 'credit-1',
      status: 'credited',
      is_credit_note: true,
      credited_invoice_id: 'inv-1',
      total: 5000,
      remaining_amount: 0,
      due_date: '2026-11-02',
      registration_journal_entry_id: 'je-credit',
      payments: [],
    })
    enqueue({ data: creditNote, error: null })
    // Before the fix the service went on: no live credit note credits a
    // credit note, and the database refused restoring it as a payable.
    enqueue({ data: null, error: null })
    enqueue({
      data: null,
      error: { code: '23514', message: 'new row for relation "supplier_invoices" violates check constraint "supplier_invoices_credit_note_not_payable"' },
    })

    const request = createMockRequest('/api/supplier-invoices/credit-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'credit-1' }))
    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: Record<string, unknown> }
    }>(response)

    expect(status).toBe(400)
    expect(body.error.code).toBe('SI_UNCREDIT_CREDIT_NOTE')
    expect(body.error.details).toMatchObject({ credit_note_id: 'credit-1', credit_note_status: 'credited', credited_invoice_id: 'inv-1' })
    // The dashboard toast reads the envelope through getErrorMessage.
    const sentence =
      'En kreditering ångras på originalfakturan, inte på kreditfakturan. Är kreditfakturan kopplad till en krediterad originalfaktura och inte redan ångrad, gå till originalfakturan och välj "Ångra kreditering" där. Annars går krediteringen inte att ångra här.'
    expect(body.error.message).toBe(sentence)
    expect(getErrorMessage(body, { context: 'supplier_invoice', statusCode: status })).toBe(sentence)
    expect(findCalls('supplier_invoices', 'update')).toEqual([])
    expect(mockReverseEntry).not.toHaveBeenCalled()
  })

  it('reverses credit JE, soft-deletes credit row, and restores original to approved when no payments', async () => {
    const original = makeSupplierInvoice({
      id: 'inv-1',
      status: 'credited',
      total: 10000,
      remaining_amount: 0,
      due_date: '2099-12-31',
      registration_journal_entry_id: 'je-reg-1',
      approved_at: '2026-01-15T10:00:00Z',
      payments: [],
    })

    // Fetch original
    enqueue({ data: original, error: null })
    // Find active (non-reversed) credit row
    enqueue({
      data: { id: 'credit-1', registration_journal_entry_id: 'je-credit' },
      error: null,
    })
    enqueueStanding('je-credit')
    mockReverseEntry.mockResolvedValue({ id: 'je-reversal' })
    // Mark credit row reversed (soft-delete)
    enqueue({ data: null, error: null })
    // Update original
    enqueue({
      data: { ...original, status: 'approved', remaining_amount: 10000 },
      error: null,
    })

    const request = createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      data: { status: string; remaining_amount: number }
      reversal_entry_id: string
    }>(response)

    expect(status).toBe(200)
    expect(body.data.status).toBe('approved')
    expect(body.data.remaining_amount).toBe(10000)
    expect(body.reversal_entry_id).toBe('je-reversal')
    expect(mockReverseEntry).toHaveBeenCalledWith(
      mockSupabase,
      'company-1',
      'user-1',
      'je-credit'
    )
  })

  it('restores to paid when full payments exist', async () => {
    const original = makeSupplierInvoice({
      id: 'inv-1',
      status: 'credited',
      total: 10000,
      remaining_amount: 0,
      payments: [
        {
          id: 'p-1',
          supplier_invoice_id: 'inv-1',
          payment_date: '2024-06-15',
          amount: 10000,
          currency: 'SEK',
          exchange_rate: null,
          exchange_rate_difference: 0,
          journal_entry_id: 'je-pay',
          transaction_id: null,
          notes: null,
          created_at: '2024-06-15T00:00:00Z',
        },
      ],
    })

    enqueue({ data: original, error: null })
    enqueue({
      data: { id: 'credit-1', registration_journal_entry_id: 'je-credit' },
      error: null,
    })
    enqueueStanding('je-credit')
    mockReverseEntry.mockResolvedValue({ id: 'je-reversal' })
    enqueue({ data: null, error: null })
    enqueue({
      data: { ...original, status: 'paid', remaining_amount: 0 },
      error: null,
    })

    const request = createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ data: { status: string } }>(response)

    expect(status).toBe(200)
    expect(body.data.status).toBe('paid')
  })

  it('handles cash method (credit row without registration_journal_entry_id): skips reverseEntry and restores to registered', async () => {
    // Pure cash-method: neither the original nor the credit row have a
    // registration JE, and kontantmetoden has no attest step, so the original
    // was never attested: 'registered' is the correct state.
    const original = makeSupplierInvoice({
      id: 'inv-1',
      status: 'credited',
      total: 5000,
      remaining_amount: 0,
      due_date: '2099-12-31',
      registration_journal_entry_id: null,
      payments: [],
    })

    enqueue({ data: original, error: null })
    enqueue({
      data: { id: 'credit-1', registration_journal_entry_id: null },
      error: null,
    })
    enqueue({ data: null, error: null })
    enqueue({
      data: { ...original, status: 'registered', remaining_amount: 5000 },
      error: null,
    })

    const request = createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      data: { status: string }
      reversal_entry_id: string | null
    }>(response)

    expect(status).toBe(200)
    expect(body.data.status).toBe('registered')
    expect(mockReverseEntry).not.toHaveBeenCalled()
    expect(body.reversal_entry_id).toBeNull()
  })

  it('continues cleanup when a concurrent undo reversed the verifikat after it was read', async () => {
    const original = makeSupplierInvoice({
      id: 'inv-1',
      status: 'credited',
      total: 5000,
      remaining_amount: 0,
      registration_journal_entry_id: 'je-reg-1',
      payments: [],
    })

    enqueue({ data: original, error: null })
    enqueue({
      data: { id: 'credit-1', registration_journal_entry_id: 'je-credit' },
      error: null,
    })
    enqueueStanding('je-credit')
    mockReverseEntry.mockRejectedValue(new CannotReverseNonPostedError('reversed'))
    enqueueReversed('je-credit')
    enqueue({ data: null, error: null })
    enqueue({
      data: { ...original, status: 'approved', remaining_amount: 5000 },
      error: null,
    })

    const request = createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
  })

  const credited = () => {
    enqueue({
      data: makeSupplierInvoice({ id: 'inv-1', status: 'credited', total: 5000, remaining_amount: 0, payments: [] }),
      error: null,
    })
    enqueue({ data: { id: 'credit-1', registration_journal_entry_id: 'je-credit' }, error: null })
  }
  const press = async () =>
    parseJsonResponse<{ reversal_entry_id?: string | null; error?: { code: string; message: string } }>(
      await POST(createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' }), createMockRouteParams({ id: 'inv-1' })),
    )

  it.each([
    ['still reads posted (corrected out of a locked year)', 'posted'],
    ['is reversed', 'reversed'],
  ])('reverses the rättelse when the verifikat the credit note names %s', async (_case, status) => {
    credited()
    enqueue({ data: { id: 'je-credit', status }, error: null })
    if (status === 'posted') enqueue({ data: [{ id: 'je-storno' }], error: null })
    enqueue({ data: [{ id: 'je-rattelse' }], error: null })
    enqueueStanding('je-rattelse')
    mockReverseEntry.mockResolvedValue({ id: 'je-reversal' })
    enqueue({ data: null, error: null })
    enqueue({ data: makeSupplierInvoice({ id: 'inv-1', status: 'registered' }), error: null })

    expect(await press()).toMatchObject({ status: 200, body: { reversal_entry_id: 'je-reversal' } })
    expect(mockReverseEntry).toHaveBeenCalledExactlyOnceWith(mockSupabase, 'company-1', 'user-1', 'je-rattelse')
  })

  it('reverses nothing when the credit was stornoed by hand and not booked again', async () => {
    credited()
    enqueueReversed('je-credit')
    enqueue({ data: null, error: null })
    enqueue({ data: makeSupplierInvoice({ id: 'inv-1', status: 'registered' }), error: null })

    expect(await press()).toMatchObject({ status: 200, body: { reversal_entry_id: null } })
    expect(mockReverseEntry).not.toHaveBeenCalled()
  })

  // The storno is refused as already made, and the credit stands all the same.
  it.each([
    ['was corrected meanwhile', () => {
      enqueueReversed('je-credit', [{ id: 'je-rattelse' }])
      enqueueStanding('je-rattelse')
    }],
    ['got its storno taken back', () => enqueueStanding('je-credit')],
    ['cannot be read again', () => enqueue({ data: null, error: { message: 'fetch failed' } })],
  ])('restores nothing when the credit %s', async (_case, readAgain) => {
    credited()
    enqueueStanding('je-credit')
    mockReverseEntry.mockRejectedValue(new EntryAlreadyReversedError())
    readAgain()

    const { status, body } = await press()
    expect(status).toBe(400)
    expect(body.error).toMatchObject({
      code: 'SI_UNCREDIT_FAILED',
      message: 'Krediteringens verifikation ändrades samtidigt. Försök igen.',
    })
    expect(findCalls('supplier_invoices', 'update')).toEqual([])
  })

  it('returns 400 with Swedish message when reverseEntry hits a locked period', async () => {
    const original = makeSupplierInvoice({
      id: 'inv-1',
      status: 'credited',
      total: 5000,
      remaining_amount: 0,
      payments: [],
    })

    enqueue({ data: original, error: null })
    enqueue({
      data: { id: 'credit-1', registration_journal_entry_id: 'je-credit' },
      error: null,
    })
    enqueueStanding('je-credit')
    mockReverseEntry.mockRejectedValue(
      new Error('Cannot create entry in locked/closed fiscal period')
    )

    const request = createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string; message: string } }>(response)

    expect(status).toBe(400)
    // Structured envelope now; the Swedish sentence rides in error.message.
    expect(body.error.code).toBe('SI_UNCREDIT_FAILED')
    expect(body.error.message).toMatch(/låst|stängd/i)
  })

  it('restores original even when no active credit row is found (credit already reversed)', async () => {
    const original = makeSupplierInvoice({
      id: 'inv-1',
      status: 'credited',
      total: 5000,
      remaining_amount: 0,
      due_date: '2099-12-31',
      registration_journal_entry_id: 'je-reg-1',
      payments: [],
    })

    enqueue({ data: original, error: null })
    // Find credit row filters out status='reversed': nothing comes back
    enqueue({ data: null, error: null })
    // Never attested: it goes back to wait for attest (crm#2165).
    enqueue({
      data: { ...original, status: 'registered', remaining_amount: 5000 },
      error: null,
    })

    const request = createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status, body } = await parseJsonResponse<{
      data: { status: string }
      reversal_entry_id: string | null
    }>(response)

    expect(status).toBe(200)
    expect(body.data.status).toBe('registered')
    expect(body.reversal_entry_id).toBeNull()
    expect(mockReverseEntry).not.toHaveBeenCalled()
  })

  it('emits supplier_invoice.uncredited event', async () => {
    const original = makeSupplierInvoice({
      id: 'inv-1',
      status: 'credited',
      total: 5000,
      remaining_amount: 0,
      due_date: '2099-12-31',
      registration_journal_entry_id: 'je-reg-1',
      payments: [],
    })

    enqueue({ data: original, error: null })
    enqueue({
      data: { id: 'credit-1', registration_journal_entry_id: 'je-credit' },
      error: null,
    })
    enqueueStanding('je-credit')
    mockReverseEntry.mockResolvedValue({ id: 'je-reversal' })
    enqueue({ data: null, error: null })
    enqueue({
      data: { ...original, status: 'registered', remaining_amount: 5000 },
      error: null,
    })

    const emitSpy = vi.spyOn(eventBus, 'emit')

    const request = createMockRequest('/api/supplier-invoices/inv-1/uncredit', { method: 'POST' })
    const response = await POST(request, createMockRouteParams({ id: 'inv-1' }))
    const { status } = await parseJsonResponse(response)

    expect(status).toBe(200)
    expect(emitSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'supplier_invoice.uncredited',
        payload: expect.objectContaining({
          reversedCreditNoteId: 'credit-1',
          reversalEntryId: 'je-reversal',
          userId: 'user-1',
        }),
      })
    )
  })
})
