import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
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

vi.mock('@/lib/events/bus', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue(undefined) },
}))

// The source-type predicate stays real: which vouchers the route syncs in TS
// is the contract under test. Only the I/O is mocked.
vi.mock('@/lib/bookkeeping/payment-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/payment-sync')>()),
  assertPaymentStornoTakesBackItsOwn: vi.fn().mockResolvedValue(undefined),
  loadPaymentEntryLinks: vi.fn().mockResolvedValue(null),
  syncInvoiceStatusFromPaymentEntry: vi.fn().mockResolvedValue(undefined),
}))

// Every log line the route and its wrapper write, so a test can say at which
// level an outcome was logged.
const logRecords = vi.hoisted(() => [] as { level: string; msg: string }[])
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return {
    ...actual,
    createLogger: (module: string, base = {}) =>
      actual.createTestLogger(module, logRecords as never, base),
  }
})

vi.mock('@/lib/core/documents/supplier-invoice-underlag', () => ({
  reanchorOrphanedSupplierInvoiceDocuments: vi.fn().mockResolvedValue(0),
}))

const planAgainAfterStornoDeleted = vi.fn()
vi.mock('@/lib/bookkeeping/accruals/supplier-invoice-plans', () => ({
  planAgainAfterStornoDeleted: (...args: unknown[]) => planAgainAfterStornoDeleted(...args),
}))

import { reanchorOrphanedSupplierInvoiceDocuments } from '@/lib/core/documents/supplier-invoice-underlag'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import {
  assertPaymentStornoTakesBackItsOwn,
  loadPaymentEntryLinks,
  syncInvoiceStatusFromPaymentEntry,
} from '@/lib/bookkeeping/payment-sync'
import { UnexplainedPaidStornoError } from '@/lib/bookkeeping/errors'

import { DELETE } from '../route'

/**
 * The DELETE handler's `.from()` / `.rpc()` order, one queued result each:
 *   1. journal_entries      (source_type/source_id, read before the teardown)
 *      a storno only: journal_entries (the original it reverses) and, when
 *      that one is SIE-imported, sie_imports (the import's state)
 *   2. document_attachments (documents about to be orphaned by the RPC)
 *   3. rpc delete_last_voucher
 */
describe('DELETE /api/bookkeeping/journal-entries/[id]', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    logRecords.length = 0
    planAgainAfterStornoDeleted.mockResolvedValue({ created: 0, failed: 0 })
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  })

  const run = () =>
    DELETE(
      createMockRequest('/api/bookkeeping/journal-entries/je-1', { method: 'DELETE' }),
      createMockRouteParams({ id: 'je-1' }),
    )

  it('re-anchors the documents the deleted voucher orphaned', async () => {
    // delete_last_voucher has to clear journal_entry_id on every attached
    // document (the FK is ON DELETE RESTRICT). A supplier invoice's retained
    // PDF must not be left floating: unanchored, it stops counting as underlag
    // everywhere while still showing up on the invoice's other verifikat.
    enqueue({ data: { id: 'je-1', source_type: 'correction', source_id: null } })
    enqueue({ data: [{ id: 'doc-1' }, { id: 'doc-2' }] })
    enqueue({ data: { deleted: true, voucher_series: 'A', voucher_number: 12 } })

    const { status } = await parseJsonResponse(await run())

    expect(status).toBe(200)
    expect(reanchorOrphanedSupplierInvoiceDocuments).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      ['doc-1', 'doc-2'],
    )
  })

  it('plans the periodisering again for the verifikat a deleted storno posted again', async () => {
    enqueue({ data: { id: 'je-1', status: 'posted', source_type: 'storno', source_id: null, import_batch_id: null, reverses_id: 'je-0' } })
    enqueue({ data: { id: 'je-0', import_batch_id: null } })
    enqueue({ data: [] })
    enqueue({ data: { deleted: true, voucher_series: 'A', voucher_number: 12 } })
    planAgainAfterStornoDeleted.mockResolvedValue({ created: 0, failed: 1 })

    const { status } = await parseJsonResponse(await run())

    // Deleted all the same; what could not be planned is an error in the log.
    expect(status).toBe(200)
    expect(planAgainAfterStornoDeleted).toHaveBeenCalledWith(expect.anything(), 'company-1', 'user-1', 'je-0')
    expect(logRecords.filter((r) => r.level === 'error')).toHaveLength(1)
  })

  it('plans nothing again when a verifikat other than a storno is deleted', async () => {
    enqueue({ data: { id: 'je-1', status: 'posted', source_type: 'manual', source_id: null, import_batch_id: null, reverses_id: null } })
    enqueue({ data: [] })
    enqueue({ data: { deleted: true, voucher_series: 'A', voucher_number: 12 } })

    expect((await parseJsonResponse(await run())).status).toBe(200)
    expect(planAgainAfterStornoDeleted).not.toHaveBeenCalled()
  })

  it('does not re-anchor when the RPC refused the delete', async () => {
    enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null } })
    enqueue({ data: [{ id: 'doc-1' }] })
    enqueue({ error: { message: 'Kan bara radera det sista verifikatet i serien.' } })

    const { status } = await parseJsonResponse(await run())

    expect(status).toBe(400)
    expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
  })

  it('passes an empty list when the voucher had no documents', async () => {
    enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null } })
    enqueue({ data: [] })
    enqueue({ data: { deleted: true, voucher_series: 'A', voucher_number: 3 } })

    const { status } = await parseJsonResponse(await run())

    expect(status).toBe(200)
    expect(reanchorOrphanedSupplierInvoiceDocuments).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      [],
    )
  })

  // Utlägg and the supplier side are reverted INSIDE delete_last_voucher, in
  // the same transaction as the delete (tests/pg/voucher-delete-registers).
  // The route must not revert them a second time: on a part payment the TS
  // sync would take the already-reverted paid_amount down to zero and wipe
  // the payment that should stand.
  it.each([
    ['an utlägg voucher', 'expense_claim', 'claim-1'],
    ['a supplier payment voucher', 'supplier_invoice_paid', 'si-1'],
    ['a supplier cash payment voucher', 'supplier_invoice_cash_payment', 'si-1'],
  ])('leaves %s to the RPC: no TS load, no TS sync', async (_label, sourceType, sourceId) => {
    enqueue({ data: { id: 'je-1', source_type: sourceType, source_id: sourceId } })
    enqueue({ data: [] })
    enqueue({ data: { deleted: true, voucher_series: 'A', voucher_number: 44 } })

    const { status } = await parseJsonResponse(await run())

    expect(status).toBe(200)
    expect(loadPaymentEntryLinks).not.toHaveBeenCalled()
    expect(syncInvoiceStatusFromPaymentEntry).not.toHaveBeenCalled()
  })

  // A posted payment verifikat whose share of a migrated invoice's paid amount
  // cannot be told (assertPaymentStornoTakesBackItsOwn, the storno's own
  // check): refused with its answer before the RPC deletes anything.
  it.each([
    ['a customer payment', 'invoice_paid', 'customer'],
    ['a supplier cash payment', 'supplier_invoice_cash_payment', 'supplier'],
  ] as const)('refuses %s the storno would refuse, before the RPC', async (_label, sourceType, kind) => {
    vi.mocked(assertPaymentStornoTakesBackItsOwn).mockRejectedValueOnce(new UnexplainedPaidStornoError('inv-1', 'F-7', kind))
    enqueue({ data: { id: 'je-1', status: 'posted', source_type: sourceType, source_id: 'inv-1' } })

    const { status, body } = await parseJsonResponse<{ error: { code: string; details: unknown } }>(await run())

    expect(status).toBe(409)
    expect(body.error).toMatchObject({
      code: 'PAYMENT_STORNO_UNEXPLAINED_PAID',
      details: { invoiceId: 'inv-1', invoiceNumber: 'F-7', invoiceKind: kind },
    })
    expect(assertPaymentStornoTakesBackItsOwn).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ id: 'je-1', source_type: sourceType, source_id: 'inv-1' }),
    )
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
    expect(syncInvoiceStatusFromPaymentEntry).not.toHaveBeenCalled()
  })

  it('stops the delete when the check cannot read the invoice', async () => {
    vi.mocked(assertPaymentStornoTakesBackItsOwn).mockRejectedValueOnce(new Error('payment storno: invoice lookup failed: boom'))
    enqueue({ data: { id: 'je-1', status: 'posted', source_type: 'invoice_paid', source_id: 'inv-1' } })

    const { status } = await parseJsonResponse(await run())

    expect(status).toBe(500)
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
  })

  // A draft never changed an invoice, and is deleted whatever links it.
  it('does not ask the check for a draft', async () => {
    enqueue({ data: { id: 'je-1', status: 'draft', source_type: 'invoice_paid', source_id: 'inv-1' } })
    enqueue({ data: [] })
    enqueue({ data: { deleted: true, voucher_series: 'A', voucher_number: 3, was_draft: true } })

    const { status } = await parseJsonResponse(await run())

    expect(status).toBe(200)
    expect(assertPaymentStornoTakesBackItsOwn).not.toHaveBeenCalled()
  })

  // The RPC refuses BEFORE deleting when the utlägg carries payout state. Its
  // message is already user-facing Swedish and must reach the user as written.
  it('answers 400 with the RPC refusal verbatim when the utlägg is already paid out', async () => {
    const refusal =
      'Verifikatet kan inte raderas: utlägget är redan utbetalt eller ligger i en utbetalning. Ångra utbetalningen först.'
    enqueue({ data: { id: 'je-1', source_type: 'expense_claim', source_id: 'claim-1' } })
    enqueue({ data: [] })
    enqueue({ error: { message: refusal, code: 'P0001' } })

    const { status, body } = await parseJsonResponse<{ error: string }>(await run())

    expect(status).toBe(400)
    expect(body.error).toBe(refusal)
    expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
  })

  // Half of a month end's currency revaluation pair is undone only by a storno
  // of each half on its own date: the RPC refuses the delete
  // (is_month_end_revaluation_half, migration 20261210021600) with a sentence
  // that names the pair and the way out, which must reach the user as written.
  it("answers 400 with the RPC refusal verbatim for half of a month end's currency revaluation pair", async () => {
    const refusal =
      'Verifikatet är ena halvan av valutaomvärderingen per månadsskifte och dess återföring, som tar ut varandra över månadsskiftet, och raderas inte ensamt. Makulera båda verifikaten, vart och ett på sitt eget datum.'
    enqueue({ data: { id: 'je-1', source_type: 'currency_revaluation', source_id: 'je-0' } })
    enqueue({ data: [] })
    enqueue({ error: { message: refusal, code: 'P0001', hint: 'fx_monthly_revaluation_pair', details: 'je-1' } })

    const { status, body } = await parseJsonResponse<{ error: string }>(await run())

    expect(status).toBe(400)
    expect(body.error).toBe(refusal)
    expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
  })

  // A verifikat dated on or before the company's lock date stays (migration
  // 20261211075112): the sentence names the lock date and the way out, and
  // must reach the user as written.
  it('answers 400 with the RPC refusal verbatim behind the lock date', async () => {
    const refusal = 'Bokföringen är låst t.o.m. 2026-03-31: använd rättelseverifikat (storno).'
    enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null } })
    enqueue({ data: [{ id: 'doc-1' }] })
    enqueue({ error: { message: refusal, code: 'P0001' } })

    const { status, body } = await parseJsonResponse<{ error: string }>(await run())

    expect(status).toBe(400)
    expect(body.error).toBe(refusal)
    expect(getErrorMessage(body, { context: 'journal_entry' })).toBe(refusal)
    expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
  })

  // The verifikat page confirms a delete for the status it shows. A draft
  // posted in another tab or by a colleague while the page still showed it
  // was deleted on a dialog that said it had never been posted (A76 in the
  // production sandbox, 2026-12-21). With expected_status the delete goes
  // through delete_voucher_if_status, which refuses a changed row by name.
  describe('expected_status', () => {
    const runWith = (query: string) =>
      DELETE(
        createMockRequest(`/api/bookkeeping/journal-entries/je-1${query}`, { method: 'DELETE' }),
        createMockRouteParams({ id: 'je-1' }),
      )

    it('deletes through delete_voucher_if_status with the confirmed status', async () => {
      enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null, import_batch_id: null, reverses_id: null } })
      enqueue({ data: [] })
      enqueue({ data: { deleted: true, voucher_series: 'A', voucher_number: 0, was_draft: true } })

      const { status, body } = await parseJsonResponse<{ data: { was_draft: boolean } }>(await runWith('?expected_status=draft'))

      expect(status).toBe(200)
      expect(body.data.was_draft).toBe(true)
      expect(mockSupabase.rpc).toHaveBeenCalledWith('delete_voucher_if_status', {
        p_company_id: 'company-1',
        p_entry_id: 'je-1',
        p_expected_status: 'draft',
      })
      expect(mockSupabase.rpc).not.toHaveBeenCalledWith('delete_last_voucher', expect.anything())
    })

    it('answers a typed 409 and deletes nothing when the draft was posted meanwhile', async () => {
      enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null, import_batch_id: null, reverses_id: null } })
      enqueue({ data: [{ id: 'doc-1' }] })
      enqueue({ error: { code: 'PT409', message: 'JOURNAL_ENTRY_STATUS_CHANGED', details: 'posted' } })

      const { status, body } = await parseJsonResponse<{
        error: { code: string; message: string; details?: { entry_id?: string; expected_status?: string; status?: string } }
      }>(await runWith('?expected_status=draft'))

      expect(status).toBe(409)
      expect(body.error.code).toBe('JOURNAL_ENTRY_STATUS_CHANGED')
      expect(body.error.message).toMatch(/^Verifikatet har ändrats sedan du öppnade det/)
      expect(body.error.details).toMatchObject({ entry_id: 'je-1', expected_status: 'draft', status: 'posted' })
      expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
      expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
    })

    it('refuses an unknown status with a 400 before anything is read', async () => {
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await runWith('?expected_status=cancelled'))

      expect(status).toBe(400)
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(mockSupabase.from).not.toHaveBeenCalled()
      expect(mockSupabase.rpc).not.toHaveBeenCalled()
    })

    it('keeps delete_last_voucher for a caller that names no status', async () => {
      enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null, import_batch_id: null, reverses_id: null } })
      enqueue({ data: [] })
      enqueue({ data: { deleted: true, voucher_series: 'A', voucher_number: 3 } })

      const { status } = await parseJsonResponse(await run())

      expect(status).toBe(200)
      expect(mockSupabase.rpc).toHaveBeenCalledWith('delete_last_voucher', { p_company_id: 'company-1', p_entry_id: 'je-1' })
    })
  })

  // The verifikat a K3 transition was booked with is undone by storno, which
  // opens the transition again: the RPC refuses the delete by its registered
  // name (PT409, migration 20261210060512), and the route answers that code,
  // an expected refusal, never an error log.
  it("answers a typed 409 naming the storno for the K3 transition's verifikat", async () => {
    enqueue({ data: { id: 'je-1', source_type: 'system', source_id: null, import_batch_id: null, reverses_id: null } })
    enqueue({ data: [] })
    enqueue({
      error: {
        code: 'PT409',
        message: 'JOURNAL_ENTRY_DELETE_K3_TRANSITION',
        hint: 'Reverse the transition voucher (storno): the transition opens again with its component splits and is booked again.',
        details: 'je-1',
      },
    })

    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: { entry_id?: string }; remediation?: { tool?: string } }
    }>(await run())

    expect(status).toBe(409)
    expect(body.error.code).toBe('JOURNAL_ENTRY_DELETE_K3_TRANSITION')
    expect(body.error.message).toMatch(/^Verifikatet bokför övergången till K3 och kan inte raderas\./)
    expect(body.error.message).toContain('Återför det med storno')
    expect(body.error.details?.entry_id).toBe('je-1')
    expect(body.error.remediation?.tool).toBe('gnubok_reverse_journal_entry')
    expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
    expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
    expect(logRecords.some((r) => r.level === 'warn' && r.msg === 'JOURNAL_ENTRY_DELETE_K3_TRANSITION')).toBe(true)
  })

  // A storno that stays (keptStornoCodeOf): refused by its registered name,
  // and the message says what to do instead.
  it.each([
    ['JOURNAL_ENTRY_DELETE_EXPENSE_PAYOUT_STORNO', 'Bokför utbetalningen på nytt', 'gnubok_record_expense_payout'],
    ['JOURNAL_ENTRY_DELETE_PAYMENT_STORNO', 'Registrera betalningen på fakturan igen', 'gnubok_match_transaction_to_invoice'],
    ['JOURNAL_ENTRY_DELETE_DEPRECIATION_STORNO', 'Stornot står kvar', 'gnubok_propose_annual_depreciation'],
  ])('answers a typed 409 for a storno the database keeps (%s)', async (code, says, tool) => {
    enqueue({ data: { id: 'je-1', source_type: 'storno', source_id: 'source-1', import_batch_id: null, reverses_id: null } })
    enqueue({ data: [] })
    enqueue({ error: { code: 'PT409', message: code, details: 'je-0' } })

    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: { entry_id?: string }; remediation?: { tool?: string } }
    }>(await run())

    expect(status).toBe(409)
    expect(body.error.code).toBe(code)
    expect(body.error.message).toContain(says)
    expect(body.error.details?.entry_id).toBe('je-1')
    expect(body.error.remediation?.tool).toBe(tool)
    expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
  })

  // A card expense's verifikat (migration 20261214161513): the RPC refuses
  // the one a card expense booked before is linked to, and a storno that
  // released one, by their registered names (PT409); the route answers each
  // as an expected refusal that says what to do instead.
  const spendRefusal = (message: string) => ({
    error: { code: 'PT409', message, hint: '...', details: 'je-1' },
  })
  type RefusalBody = { error: { code: string; message: string; details?: { entry_id?: string }; remediation?: { tool?: string } } }

  // A register's foreign key (ON DELETE RESTRICT) refuses the delete: an
  // expected refusal in the register's own words, never an error log.
  it.each([
    [
      'the verifikat a periodisering starts from',
      'accrual_schedules_origin_journal_entry_id_fkey',
      'accrual_schedules',
      'accrual_origin',
      'En periodisering utgår från verifikatet, så det kan inte raderas. Om verifikatet bokför en faktura krediterar du fakturan, annars återför du verifikatet med storno. Ligger en periodisering som lagts upp för hand kvar ångrar du den under Periodiseringar.',
    ],
    [
      "a periodisering's month",
      'accrual_schedule_installments_journal_entry_id_fkey',
      'accrual_schedule_installments',
      'accrual_release',
      'Verifikatet löser upp en periodisering och kan inte raderas. Gör en rättelse (storno) i stället.',
    ],
    [
      'a planned depreciation',
      'depreciation_schedules_journal_entry_id_fkey',
      'depreciation_schedules',
      'depreciation',
      'Verifikatet bokför en avskrivning i anläggningsregistret och kan inte raderas. Gör en rättelse (storno) i stället.',
    ],
  ])('answers a typed 409 for %s', async (_label, constraint, table, register, sentence) => {
    enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null, import_batch_id: null, reverses_id: null } })
    enqueue({ data: [] })
    enqueue({
      error: {
        code: '23503',
        message: `update or delete on table "journal_entries" violates foreign key constraint "${constraint}" on table "${table}"`,
        details: `Key (id)=(je-1) is still referenced from table "${table}".`,
        hint: null,
      },
    })

    const { status, body } = await parseJsonResponse<{
      error: { code: string; message: string; details?: Record<string, unknown> }
    }>(await run())

    expect(status).toBe(409)
    expect(body.error).toMatchObject({
      code: 'JOURNAL_ENTRY_DELETE_BLOCKED_BY_REGISTER',
      message: sentence,
      details: { entry_id: 'je-1', register },
    })
    expect(getErrorMessage(body, { context: 'journal_entry' })).toBe(sentence)
    expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
    expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
  })

  it('answers a typed 409 naming the storno for the verifikat a card expense is linked to', async () => {
    enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null, import_batch_id: null, reverses_id: null } })
    enqueue({ data: [] })
    enqueue(spendRefusal('JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK'))

    const { status, body } = await parseJsonResponse<RefusalBody>(await run())

    expect(status).toBe(409)
    expect(body.error.code).toBe('JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK')
    expect(body.error.message).toMatch(/^Verifikatet bokför en kortutgift i Kortköp och kan inte raderas/)
    expect(body.error.message).toContain('Återför det med storno')
    expect(body.error.details?.entry_id).toBe('je-1')
    expect(body.error.remediation?.tool).toBe('gnubok_reverse_journal_entry')
    expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
    expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
    expect(logRecords.some((r) => r.level === 'warn' && r.msg === 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK')).toBe(true)
  })

  it('answers a typed 409 for a storno that released a card expense, pointing at the linked verifikat, never at this storno', async () => {
    enqueue({ data: { id: 'je-1', source_type: 'storno', source_id: null, import_batch_id: null, reverses_id: 'je-0' } })
    // The SIE pre-check reads the reversed verifikat: no SIE import.
    enqueue({ data: { import_batch_id: null, status: 'reversed' } })
    enqueue({ data: [] })
    enqueue(spendRefusal('JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO'))

    const { status, body } = await parseJsonResponse<RefusalBody>(await run())

    expect(status).toBe(409)
    expect(body.error.code).toBe('JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO')
    expect(body.error.message).toContain('Stornot står kvar')
    expect(body.error.message).toContain('återför verifikatet som utgiften är kopplad till')
    expect(body.error.message).not.toContain('Återför det med storno')
    expect(body.error.details?.entry_id).toBe('je-1')
    expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
    expect(logRecords.some((r) => r.level === 'warn' && r.msg === 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO')).toBe(true)
  })

  // The payment row and bank rows are linked by ON DELETE SET NULL FKs, so the
  // route must read them while the entry exists and hand them to the sync:
  // looked up after the RPC they are gone, and the payment row stayed in the
  // invoice's history.
  it('loads the payment links before the delete and passes them to the sync', async () => {
    const links = {
      paymentRows: [{ id: 'ip-1', amount: 1500, transaction_id: null }],
      transactionIds: [],
    }
    const order: string[] = []
    vi.mocked(loadPaymentEntryLinks).mockImplementationOnce(async () => {
      order.push('load')
      return links
    })
    const rpc = mockSupabase.rpc
    enqueue({ data: { id: 'je-1', source_type: 'invoice_paid', source_id: 'inv-1' } })
    enqueue({ data: [] })
    enqueue({ data: { deleted: true, voucher_series: 'K', voucher_number: 67 } })
    vi.mocked(syncInvoiceStatusFromPaymentEntry).mockImplementationOnce(async () => {
      order.push('sync')
    })

    const { status } = await parseJsonResponse(await run())

    expect(status).toBe(200)
    expect(order).toEqual(['load', 'sync'])
    expect(vi.mocked(loadPaymentEntryLinks).mock.invocationCallOrder[0]).toBeLessThan(
      rpc.mock.invocationCallOrder[0],
    )
    expect(syncInvoiceStatusFromPaymentEntry).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      { id: 'je-1', source_type: 'invoice_paid', source_id: 'inv-1' },
      links,
    )
  })

  it('refuses the delete when the payment links cannot be read', async () => {
    vi.mocked(loadPaymentEntryLinks).mockRejectedValueOnce(
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
    )
    enqueue({ data: { id: 'je-1', source_type: 'invoice_paid', source_id: 'inv-1' } })

    const { status } = await parseJsonResponse(await run())

    expect(status).toBeGreaterThanOrEqual(500)
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
    expect(syncInvoiceStatusFromPaymentEntry).not.toHaveBeenCalled()
  })

  // Read as missing, a customer payment's verifikat would be deleted with no
  // payment sync after it: the invoice would stay paid with no verifikat.
  it('refuses the delete when the verifikat itself cannot be read', async () => {
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    const { status } = await parseJsonResponse(await run())

    expect(status).toBeGreaterThanOrEqual(500)
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
    expect(loadPaymentEntryLinks).not.toHaveBeenCalled()
    expect(syncInvoiceStatusFromPaymentEntry).not.toHaveBeenCalled()
  })

  // Read as none, the documents the delete orphans would never be re-anchored.
  it('refuses the delete when the linked documents cannot be read', async () => {
    enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null } })
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })

    const { status } = await parseJsonResponse(await run())

    expect(status).toBeGreaterThanOrEqual(500)
    expect(mockSupabase.rpc).not.toHaveBeenCalled()
    expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
  })
  // PH 212, crm#1438: the database never deletes an SIE-imported verifikat
  // (retain_sie_batch_entry, 55000) nor the storno of an undone SIE import
  // (retain_sie_undo_reversal, P0001). The route refuses both up front with a
  // typed 409 that names the way out, and never as an error log.
  describe('SIE imports', () => {
    type Envelope = { error: { code: string; message: string; remediation?: { tool?: string } } }

    it('refuses an SIE-imported verifikat before touching anything', async () => {
      enqueue({
        data: { id: 'je-1', source_type: 'import', source_id: null, import_batch_id: 'imp-1', reverses_id: null },
      })

      const { status, body } = await parseJsonResponse<Envelope>(await run())

      expect(status).toBe(409)
      expect(body.error.code).toBe('JOURNAL_ENTRY_DELETE_SIE_BATCH_ENTRY')
      expect(body.error.message).toMatch(/^Verifikationen kommer från en SIE-import/)
      expect(body.error.message).toContain('Importhistorik')
      expect(body.error.remediation?.tool).toBe('gnubok_undo_sie_import')
      expect(mockSupabase.rpc).not.toHaveBeenCalled()
      expect(loadPaymentEntryLinks).not.toHaveBeenCalled()
      expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
      expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
      expect(logRecords.some((r) => r.level === 'warn' && r.msg === 'JOURNAL_ENTRY_DELETE_SIE_BATCH_ENTRY')).toBe(true)
    })

    it('refuses the storno of an undone SIE import before touching anything', async () => {
      enqueue({
        data: { id: 'je-1', source_type: 'storno', source_id: null, import_batch_id: null, reverses_id: 'orig-1' },
      })
      enqueue({ data: { import_batch_id: 'imp-1', status: 'reversed' } })
      enqueue({ data: { job_state: 'undone', status: 'undone' } })

      const { status, body } = await parseJsonResponse<Envelope>(await run())

      expect(status).toBe(409)
      expect(body.error.code).toBe('JOURNAL_ENTRY_DELETE_SIE_UNDO_STORNO')
      expect(body.error.message).toMatch(/^Verifikationen makulerar en ångrad SIE-import/)
      expect(body.error.message).toContain('Gör om migrering')
      expect(mockSupabase.rpc).not.toHaveBeenCalled()
      expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
    })

    it('still deletes the storno of one verifikat of a completed import', async () => {
      enqueue({
        data: { id: 'je-1', source_type: 'storno', source_id: null, import_batch_id: null, reverses_id: 'orig-1' },
      })
      enqueue({ data: { import_batch_id: 'imp-1', status: 'reversed' } })
      enqueue({ data: { job_state: 'completed', status: 'completed' } })
      enqueue({ data: [] })
      enqueue({ data: { deleted: true, voucher_series: 'A', voucher_number: 120 } })

      const { status } = await parseJsonResponse(await run())

      expect(status).toBe(200)
      expect(mockSupabase.rpc).toHaveBeenCalledWith('delete_last_voucher', {
        p_company_id: 'company-1',
        p_entry_id: 'je-1',
      })
    })

    it.each([
      ['55000', 'SIE batch entries cannot be deleted; use batch storno', 'JOURNAL_ENTRY_DELETE_SIE_BATCH_ENTRY'],
      ['P0001', 'Voucher of an undone SIE import cannot be restored; its storno must stay', 'JOURNAL_ENTRY_DELETE_SIE_UNDO_STORNO'],
    ])('answers the trigger refusal %s as the same typed 409, logged as a warning', async (code, message, expected) => {
      // The import changed between the read and the RPC (an undo started).
      enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null, import_batch_id: null, reverses_id: null } })
      enqueue({ data: [] })
      enqueue({ error: { code, message, details: null, hint: null } })

      const { status, body } = await parseJsonResponse<Envelope>(await run())

      expect(status).toBe(409)
      expect(body.error.code).toBe(expected)
      expect(body.error.message).not.toContain(message)
      expect(reanchorOrphanedSupplierInvoiceDocuments).not.toHaveBeenCalled()
      expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
      expect(logRecords.some((r) => r.level === 'warn' && r.msg === expected)).toBe(true)
    })

    it('keeps logging an unexpected RPC failure as an error', async () => {
      enqueue({ data: { id: 'je-1', source_type: 'manual', source_id: null } })
      enqueue({ data: [] })
      enqueue({ error: { code: 'XX000', message: 'something broke' } })

      const { status } = await parseJsonResponse(await run())

      expect(status).toBe(400)
      expect(logRecords.some((r) => r.level === 'error' && r.msg === 'delete_last_voucher failed')).toBe(true)
    })
  })
})
