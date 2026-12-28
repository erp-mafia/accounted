/**
 * The approval of a staged link_transaction_journal_entry, driven through
 * the public commitPendingOperation dispatcher.
 *
 * The MCP tool gnubok_link_transaction_to_journal_entry is generated from
 * the operation transactions.link-journal-entry and stages its input; the
 * approval runs the same operation (commitRegisteredOperation), whose
 * service is lib/transactions/link-journal-entry.ts, also behind the REST
 * route (app/api/transactions/[id]/link-journal-entry/__tests__/route.test.ts)
 * and v1. These tests focus on the approval wiring.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// The sale-first rule (defer_invoice_booking) has its own suites
// (lib/invoices/__tests__/sale-first.test.ts and the deferred-door tests);
// here no invoice needs its sale booked first.
vi.mock('@/lib/invoices/sale-first', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/sale-first')>()),
  planSaleBeforeSettlement: vi.fn(async () => ({ ok: true, required: false })),
  planSaleBeforeSettlementById: vi.fn(async () => ({ ok: true, required: false })),
  planSalesBeforeBatchSettlement: vi.fn(async () => ({ ok: true, plans: [] })),
}))
import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase, enqueueBankLinkLeg, makeTransaction, makeInvoice } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/invoices/match-log', () => ({
  logMatchEvent: vi.fn(),
}))

import { commitPendingOperation } from '../commit'

const TX_UUID = '550e8400-e29b-41d4-a716-446655440000'
const JE_UUID = '550e8400-e29b-41d4-a716-446655440001'
const INV_UUID = '550e8400-e29b-41d4-a716-446655440002'

function makePendingOp(overrides: Partial<PendingOperation>): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'link_transaction_journal_entry',
    status: 'pending',
    title: 'test',
    params: {},
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-05-30T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-05-30T00:00:00Z',
    ...overrides,
  } as PendingOperation
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: link_transaction_journal_entry', () => {
  it('returns 400 when transaction_id is missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({ params: { journal_entry_id: JE_UUID } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.error).toMatch(/transaction_id/i)
  })

  it('returns 404 when transaction not found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: null }) // tx fetch: no row
    enqueue({ data: null, error: null }) // dispatcher's auto-reject update

    const op = makePendingOp({
      params: { transaction_id: TX_UUID, journal_entry_id: JE_UUID },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    // 404 is auto-rejected by the dispatcher (so the user can re-stage with
    // adjusted inputs); the originating http_status is preserved on the
    // result for the caller to inspect.
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(404)
  })

  it('keeps the proposal pending when the transaction read fails, instead of rejecting it as not found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }) // tx fetch
    enqueue({ data: null, error: null }) // dispatcher: back to pending

    const op = makePendingOp({
      params: { transaction_id: TX_UUID, journal_entry_id: JE_UUID },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result).toMatchObject({ status: 'failed', code: 'TRANSIENT_ERROR', operation_status: 'pending' })
  })

  it('returns 400 when transaction already linked to a LIVE (posted) entry', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: makeTransaction({ id: TX_UUID, journal_entry_id: 'je-prior' }),
      error: null,
    })
    enqueue({ data: { status: 'posted' }, error: null }) // hasLiveJournalEntryLink: prior link is live
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: { transaction_id: TX_UUID, journal_entry_id: JE_UUID },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.code).toBe('LINK_TX_TX_ALREADY_LINKED')
    expect(result.error).toBe('Transaktionen är redan kopplad till en verifikation.')
  })

  it('re-links a transaction stranded on a reversed entry (#988)', async () => {
    // The tx still points at a status='reversed' entry (a storno/correction left
    // the pointer behind). The UI shows it as "utan koppling"; the guard must
    // agree and let it be linked to another posted verifikat.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: makeTransaction({ id: TX_UUID, journal_entry_id: 'je-reversed', amount: 1000, date: '2026-05-15' }),
      error: null,
    })
    enqueue({ data: { status: 'reversed' }, error: null }) // hasLiveJournalEntryLink: stale link
    enqueue({
      data: { id: JE_UUID, status: 'posted', voucher_series: 'A', voucher_number: 12, entry_date: '2026-05-15' },
      error: null,
    }) // target JE fetch
    enqueueBankLinkLeg(enqueue)
    enqueue({ data: [{ id: TX_UUID }], error: null }) // tx UPDATE (overwrites the stale pointer)
    enqueue({ data: null, error: null }) // logMatchEvent insert
    enqueue({ data: null, error: null }) // dispatcher commit update

    const op = makePendingOp({
      params: { transaction_id: TX_UUID, journal_entry_id: JE_UUID },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      transaction_id: TX_UUID,
      journal_entry_id: JE_UUID,
      voucher_label: 'A-12',
    })
  })

  it('returns 400 when JE is not posted', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: makeTransaction({ id: TX_UUID, journal_entry_id: null }),
      error: null,
    })
    enqueue({
      data: {
        id: JE_UUID,
        status: 'draft',
        voucher_series: 'A',
        voucher_number: 1,
        entry_date: '2026-05-15',
      },
      error: null,
    })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: { transaction_id: TX_UUID, journal_entry_id: JE_UUID },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.code).toBe('LINK_TX_JE_NOT_POSTED')
    expect(result.error).toBe('Endast bokförda verifikationer kan kopplas till en banktransaktion.')
  })

  it('happy path: links tx without invoice, no new bookkeeping created', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: makeTransaction({ id: TX_UUID, journal_entry_id: null, amount: 1000, date: '2026-05-15' }),
      error: null,
    })
    enqueue({
      data: {
        id: JE_UUID,
        status: 'posted',
        voucher_series: 'A',
        voucher_number: 12,
        entry_date: '2026-05-15',
      },
      error: null,
    })
    enqueueBankLinkLeg(enqueue)
    enqueue({ data: [{ id: TX_UUID }], error: null }) // tx UPDATE
    enqueue({ data: null, error: null }) // logMatchEvent insert
    enqueue({ data: null, error: null }) // dispatcher commit update

    const op = makePendingOp({
      params: { transaction_id: TX_UUID, journal_entry_id: JE_UUID },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      transaction_id: TX_UUID,
      journal_entry_id: JE_UUID,
      voucher_label: 'A-12',
      invoice_id: null,
      invoice_status: null,
    })
  })

  it('commits a row staged in the old shape (invoice_id: null) as the same notes-free link', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: makeTransaction({ id: TX_UUID, journal_entry_id: null, amount: 1000, date: '2026-05-15' }),
      error: null,
    })
    enqueue({
      data: { id: JE_UUID, status: 'posted', voucher_series: 'A', voucher_number: 12, entry_date: '2026-05-15' },
      error: null,
    })
    enqueueBankLinkLeg(enqueue)
    enqueue({ data: [{ id: TX_UUID }], error: null }) // tx UPDATE
    enqueue({ data: null, error: null }) // logMatchEvent insert
    enqueue({ data: null, error: null }) // dispatcher commit update

    // The hand-written tool staged invoice_id: null when none was given.
    const op = makePendingOp({
      params: { transaction_id: TX_UUID, journal_entry_id: JE_UUID, invoice_id: null },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ journal_entry_id: JE_UUID, invoice_id: null })
    expect(findCalls('transactions', 'update')[0]?.[0]).toMatchObject({ journal_entry_id: JE_UUID, invoice_id: null })
    expect(findCalls('invoices', 'update')).toEqual([])
  })

  it('happy path with invoice: links tx, flips invoice to paid', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: makeTransaction({ id: TX_UUID, journal_entry_id: null, amount: 1000, date: '2026-05-15' }),
      error: null,
    })
    enqueue({
      data: {
        id: JE_UUID,
        status: 'posted',
        voucher_series: 'A',
        voucher_number: 1,
        entry_date: '2026-05-15',
      },
      error: null,
    })
    enqueueBankLinkLeg(enqueue)
    enqueue({
      data: makeInvoice({
        id: INV_UUID,
        status: 'sent',
        total: 1000,
        remaining_amount: 1000,
        paid_amount: 0,
        currency: 'SEK',
      }),
      error: null,
    })
    // invoice_settlement_side: a booked invoice settles on the 151x credit
    enqueue({ data: { settlement_side: 'ar_credit', account_prefix: '151', entry_side: 'credit' }, error: null })
    // the voucher's lines on that side: the 1510 credit
    enqueue({ data: [{ account_number: '1510', debit_amount: 0, credit_amount: 1000 }], error: null })
    enqueue({ data: [{ id: TX_UUID }], error: null }) // tx UPDATE
    enqueue({ data: [{ id: INV_UUID }], error: null }) // optimistic-lock invoice UPDATE
    enqueue({ data: { id: 'ip-1' }, error: null }) // invoice_payments INSERT
    enqueue({ data: null, error: null }) // logMatchEvent insert
    enqueue({ data: null, error: null }) // dispatcher commit update

    const op = makePendingOp({
      params: {
        transaction_id: TX_UUID,
        journal_entry_id: JE_UUID,
        invoice_id: INV_UUID,
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({
      invoice_id: INV_UUID,
      invoice_status: 'paid',
      paid_amount: 1000,
      remaining_amount: 0,
    })
  })

  it('rejects a credit note before linking the transaction', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: makeTransaction({ id: TX_UUID, journal_entry_id: null, amount: 1000 }),
      error: null,
    })
    enqueue({
      data: {
        id: JE_UUID,
        status: 'posted',
        voucher_series: 'A',
        voucher_number: 1,
        entry_date: '2026-05-15',
      },
      error: null,
    })
    enqueueBankLinkLeg(enqueue)
    enqueue({
      data: makeInvoice({
        id: INV_UUID,
        status: 'sent',
        total: -1000,
        remaining_amount: -1000,
        credited_invoice_id: 'original-invoice-1',
      }),
      error: null,
    })
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        transaction_id: TX_UUID,
        journal_entry_id: JE_UUID,
        invoice_id: INV_UUID,
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.code).toBe('LINK_TX_INVOICE_CREDIT_NOTE')
    expect(result.error).toBe('Kreditfakturor kan inte registreras som betalda.')
  })

  it('keeps the database reason in the log, and says none of it, when the transaction UPDATE fails (LINK_TX_DB_ERROR)', async () => {
    // Certain incoming payments failed here every time, and nobody could tell
    // why. The reason is written to the log with the proposal's id; the
    // approver gets a sentence, never the constraint.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: makeTransaction({ id: TX_UUID, journal_entry_id: null, amount: 313, date: '2026-05-15' }),
      error: null,
    })
    enqueue({
      data: {
        id: JE_UUID,
        status: 'posted',
        voucher_series: 'A',
        voucher_number: 12,
        entry_date: '2026-05-15',
      },
      error: null,
    })
    enqueueBankLinkLeg(enqueue)
    const pgMessage =
      'new row for relation "transactions" violates check constraint "transactions_is_ignored_no_journal_entry"'
    enqueue({ data: null, error: { message: pgMessage, code: '23514' } }) // tx UPDATE fails
    enqueue({ data: null, error: null }) // dispatcher's reject/fail update

    const op = makePendingOp({
      params: { transaction_id: TX_UUID, journal_entry_id: JE_UUID },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(500)
    expect(result.error).toMatch(/^Ett oväntat fel uppstod/)
    expect(JSON.stringify(result)).not.toContain('constraint')
    const said = logged.mock.calls.map((args) => args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')).join('\n')
    logged.mockRestore()
    expect(said).toContain('transactions_is_ignored_no_journal_entry')
    expect(said).toContain('op-1')
  })

  it('stays pending, TRANSIENT_ERROR, while an SIE import holds the verifikat\'s year (55P03): the same approval goes through shortly', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: makeTransaction({ id: TX_UUID, journal_entry_id: null, amount: 1000, date: '2026-05-15' }),
      error: null,
    })
    enqueue({
      data: { id: JE_UUID, status: 'posted', voucher_series: 'A', voucher_number: 12, entry_date: '2026-05-15' },
      error: null,
    })
    enqueueBankLinkLeg(enqueue)
    enqueue({ data: null, error: { code: '55P03', message: 'could not obtain lock on row in relation "fiscal_periods"' } }) // tx UPDATE held back
    enqueue({ data: null, error: null }) // the claim is released

    const op = makePendingOp({ params: { transaction_id: TX_UUID, journal_entry_id: JE_UUID } })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(503)
    expect(result.code).toBe('TRANSIENT_ERROR')
    expect(result.operation_status).toBe('pending')
  })

  it('returns 409 LINK_TX_INVOICE_RACE when optimistic lock loses', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'op-1' }, error: null }) // CAS claim
    enqueue({
      data: makeTransaction({ id: TX_UUID, journal_entry_id: null, amount: 1000, date: '2026-05-15' }),
      error: null,
    })
    enqueue({
      data: {
        id: JE_UUID,
        status: 'posted',
        voucher_series: 'A',
        voucher_number: 1,
        entry_date: '2026-05-15',
      },
      error: null,
    })
    enqueueBankLinkLeg(enqueue)
    enqueue({
      data: makeInvoice({ id: INV_UUID, status: 'sent', total: 1000, remaining_amount: 1000 }),
      error: null,
    })
    enqueue({ data: [{ id: TX_UUID }], error: null }) // tx UPDATE succeeds
    enqueue({ data: [], error: null }) // optimistic invoice UPDATE returns 0 rows
    enqueue({ data: null, error: null }) // compensating rollback restores tx
    enqueue({ data: null, error: null }) // dispatcher's reject update

    const op = makePendingOp({
      params: {
        transaction_id: TX_UUID,
        journal_entry_id: JE_UUID,
        invoice_id: INV_UUID,
      },
    })
    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    // 409 is auto-rejected by the dispatcher (a fresh stage with the latest
    // invoice state will succeed if the racing payer didn't already settle).
    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
  })
})
