/**
 * A categorize_transaction staged with document_id attaches the underlag and
 * books the row in one approval. The pin's dry run and the booking's dry run
 * come first, so a booking that would be refused pins nothing; then the
 * document is pinned, exactly as an approved attach_document_to_transaction
 * pins it (fit checked), so the booking anchors it on the verifikat. A refused
 * pin books nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import type { PendingOperation } from '@/types'

const { attach, categorize, refusal } = vi.hoisted(() => ({ attach: vi.fn(), categorize: vi.fn(), refusal: vi.fn() }))
vi.mock('@/lib/transactions/document-attach', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/document-attach')>()),
  attachDocumentToTransaction: (...args: unknown[]) => attach(...args),
}))
vi.mock('@/lib/transactions/categorize-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/categorize-core')>()),
  categorizeMatchedTransaction: (...args: unknown[]) => categorize(...args),
  matchedTransactionRefusal: (...args: unknown[]) => refusal(...args),
}))
// Booking review rules (accounted#130): none here; the queued mock would
// otherwise hand their read a response queued for the operation.
vi.mock('@/lib/booking-review/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/booking-review/rules')>()),
  loadActiveBookingReviewRules: vi.fn(async () => []),
}))

import { commitPendingOperation } from '../commit'

const TX = '11111111-1111-4111-8111-111111111111'
const DOC = '22222222-2222-4222-8222-222222222222'
const OTHER_TX = '33333333-3333-4333-8333-333333333333'

function op(params: Record<string, unknown>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'categorize_transaction',
    status: 'pending',
    title: 'Kategorisera: Cloudhost -125 SEK',
    params: { transaction_id: TX, category: 'expense_software', vat_treatment: null, vat_amount: null, account_override: '6540', ...params },
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-12-07T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-12-07T00:00:00Z',
  } as unknown as PendingOperation
}

function client() {
  const queued = createQueuedMockSupabase()
  queued.enqueue({ data: { id: 'op-1', updated_at: '2026-12-07T10:00:00Z' }, error: null }) // CAS claim
  return queued
}

const PINNED = { transaction_id: TX, document_id: DOC, previous_document_id: null, journal_entry_id: null, moved_from_transaction_ids: [] }
const PIN_PREVIEW = { replaces_document: false, adds_to_verifikat: false, moves_from_transaction_ids: [] }

/** The attach service: a dry run answers its preview, the real run pins. */
function attachAnswers(preview: Record<string, unknown> = PIN_PREVIEW, order?: string[]) {
  attach.mockImplementation(async (_ctx: unknown, _tx: unknown, _doc: unknown, options: { dryRun?: boolean }) => {
    order?.push(options.dryRun ? 'pin dry run' : 'pin')
    return options.dryRun ? { ok: true, dryRun: true, preview } : { ok: true, data: PINNED }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  refusal.mockResolvedValue(null)
  categorize.mockResolvedValue({ data: { transaction_id: TX, journal_entry_id: 'je-1' } })
})

describe('commitPendingOperation: categorize_transaction with document_id', () => {
  it("checks the pin and the booking first, then pins the document with the fit check and books the row", async () => {
    const order: string[] = []
    attachAnswers(PIN_PREVIEW, order)
    refusal.mockImplementation(async () => {
      order.push('booking dry run')
      return null
    })
    categorize.mockImplementation(async () => {
      order.push('book')
      return { data: { transaction_id: TX, journal_entry_id: 'je-1' } }
    })
    const { supabase } = client()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op({ document_id: DOC, mismatch_reason: 'Delbetalning' }))

    expect(order).toEqual(['pin dry run', 'booking dry run', 'pin', 'book'])
    expect(attach).toHaveBeenLastCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1', pendingOperationId: 'op-1' }),
      TX,
      DOC,
      expect.objectContaining({ dryRun: false, checkFit: true, mismatchReason: 'Delbetalning' }),
    )
    // The booking's dry run reads the document as the row's underlag.
    expect(refusal).toHaveBeenCalledWith(supabase, 'user-1', 'company-1', TX, expect.objectContaining({ accountOverride: '6540' }), DOC)
    expect(categorize).toHaveBeenCalledWith(supabase, 'user-1', 'company-1', TX, expect.objectContaining({ category: 'expense_software', accountOverride: '6540' }))
    expect(result).toMatchObject({
      status: 'committed',
      data: { journal_entry_id: 'je-1', attached_document: { document_id: DOC, previous_document_id: null, moved_from_transaction_ids: [] } },
    })
  })

  it('pins nothing when the booking would be refused (a row booked since staging)', async () => {
    attachAnswers()
    refusal.mockResolvedValue({ error: 'Transaktionen är redan bokförd.', errorCode: 'TX_CATEGORIZE_ALREADY_BOOKED', status: 409 })
    const { supabase } = client()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op({ document_id: DOC }))

    expect(attach.mock.calls.every((call) => (call[3] as { dryRun?: boolean }).dryRun === true)).toBe(true)
    expect(categorize).not.toHaveBeenCalled()
    expect(result).toMatchObject({ code: 'TX_CATEGORIZE_ALREADY_BOOKED' })
  })

  it.each([
    ['replace the document the row holds', { ...PIN_PREVIEW, replaces_document: true }],
    ['move the document off another transaction', { ...PIN_PREVIEW, moves_from_transaction_ids: [OTHER_TX] }],
  ])('pins and books nothing when the pin would now %s, which the proposal never showed', async (_case, preview) => {
    attachAnswers(preview)
    const { supabase } = client()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op({ document_id: DOC }))

    expect(attach).toHaveBeenCalledTimes(1)
    expect(refusal).not.toHaveBeenCalled()
    expect(categorize).not.toHaveBeenCalled()
    expect(result.status).not.toBe('committed')
    expect(String(result.error)).toContain('ändrats sedan förslaget skapades')
  })

  it('books nothing when the document does not fit the row', async () => {
    attach.mockResolvedValue({ ok: false, code: 'DOC_ROW_MISMATCH', details: { kind: 'other_purchase' } })
    const { supabase } = client()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op({ document_id: DOC }))

    expect(categorize).not.toHaveBeenCalled()
    expect(result).toMatchObject({ code: 'DOC_ROW_MISMATCH' })
    expect(result.status).not.toBe('committed')
  })

  it("pins and books nothing when the pin's dry run fails: a replace or a move it would have shown cannot be ruled out", async () => {
    attach.mockImplementation(async (_ctx: unknown, _tx: unknown, _doc: unknown, options: { dryRun?: boolean }) =>
      options.dryRun ? { ok: false, code: 'UNKNOWN_ERROR' } : { ok: true, data: PINNED },
    )
    const { supabase } = client()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op({ document_id: DOC }))

    expect(attach).toHaveBeenCalledTimes(1)
    expect(attach.mock.calls[0][3]).toMatchObject({ dryRun: true })
    expect(refusal).not.toHaveBeenCalled()
    expect(categorize).not.toHaveBeenCalled()
    expect(result).toMatchObject({ code: 'UNKNOWN_ERROR' })
    expect(result.status).not.toBe('committed')
  })

  it('refuses a tampered document id before anything is checked, pinned or booked', async () => {
    const { supabase } = client()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op({ document_id: 'not-a-uuid' }))

    expect(attach).not.toHaveBeenCalled()
    expect(refusal).not.toHaveBeenCalled()
    expect(categorize).not.toHaveBeenCalled()
    expect(result).toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  it('checks and pins with copy when it was staged, and names the document it copied', async () => {
    const COPY = '44444444-4444-4444-8444-444444444444'
    attach.mockImplementation(async (_ctx: unknown, _tx: unknown, _doc: unknown, options: { dryRun?: boolean }) =>
      options.dryRun
        ? { ok: true, dryRun: true, preview: { ...PIN_PREVIEW, copy_of_document_id: DOC } }
        : { ok: true, data: { ...PINNED, document_id: COPY, copy_of_document_id: DOC } },
    )
    const { supabase } = client()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op({ document_id: DOC, copy: true }))

    expect(attach.mock.calls.map((call) => call[3])).toEqual([
      expect.objectContaining({ dryRun: true, copy: true }),
      expect.objectContaining({ dryRun: false, copy: true }),
    ])
    expect(result).toMatchObject({
      status: 'committed',
      data: { journal_entry_id: 'je-1', attached_document: { document_id: COPY, copy_of_document_id: DOC } },
    })
  })

  it('refuses a tampered copy before anything is checked, pinned or booked', async () => {
    const { supabase } = client()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op({ document_id: DOC, copy: 'yes' }))

    expect(attach).not.toHaveBeenCalled()
    expect(categorize).not.toHaveBeenCalled()
    expect(result).toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  it('keeps a booking without document_id as it was: nothing is pinned', async () => {
    const { supabase } = client()

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op({}))

    expect(attach).not.toHaveBeenCalled()
    expect(refusal).not.toHaveBeenCalled()
    expect(result).toMatchObject({ status: 'committed', data: { journal_entry_id: 'je-1' } })
    expect(result.data).not.toHaveProperty('attached_document')
  })
})
