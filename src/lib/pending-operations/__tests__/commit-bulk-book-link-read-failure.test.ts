/**
 * A key approves a staged bulk link (bulk_book_transactions with
 * existing_journal_entry_id) while the company has booking review rules, and
 * the read of the verifikat the hard block judges does not answer (a
 * statement timeout). Nothing is booked or linked before that read, so the
 * proposal goes back to pending and the same approval can be given again, as
 * after a failed read behind the bank row gate (BANK_ROW_READ_FAILED); a
 * timeout does not use the proposal up.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createRowsMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'
import { detectBookingDuplicate } from '@/lib/transactions/booking-duplicate-detection'

import { commitPendingOperation } from '../commit'

vi.mock('@/lib/transactions/booking-duplicate-detection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/booking-duplicate-detection')>()),
  detectBookingDuplicate: vi.fn(),
}))

const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OPERATION = '77777777-7777-4777-8777-777777777777'
const TX = '11111111-1111-4111-8111-111111111111'
const JE = '22222222-2222-4222-8222-222222222222'

const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }

function stagedLink(): PendingOperation {
  return {
    id: OPERATION,
    user_id: 'user-1',
    company_id: COMPANY,
    operation_type: 'bulk_book_transactions',
    status: 'pending',
    title: 'Länka 1 transaktioner -1 250,00 SEK 2026-11-03 till verifikat: Kontorsvaruhuset',
    params: { tx_ids: [TX], existing_journal_entry_id: JE },
    preview_data: { tx_count: 1, tx_date: '2026-11-03', tx_sum: -1250, currency: 'SEK', direction: 'expense', mode: 'link_existing' },
    result_data: null,
    actor_type: 'api_key',
    actor_id: 'key-1',
    actor_label: 'Bokföringsrobot',
    risk_level: 'high',
    agent_metadata: null,
    rejection_category: null,
    rejection_reason: null,
    created_at: '2026-11-03T09:00:00Z',
    resolved_at: null,
    updated_at: '2026-11-03T09:00:00Z',
  } as unknown as PendingOperation
}

function database() {
  const db = createRowsMockSupabase({
    pending_operations: [{ id: OPERATION, company_id: COMPANY, status: 'pending' }],
    transactions: [
      {
        id: TX,
        company_id: COMPANY,
        amount: -1250,
        currency: 'SEK',
        description: 'Kortköp',
        merchant_name: 'Kontorsvaruhuset',
        original_description: null,
        date: '2026-11-03',
        amount_sek: null,
        exchange_rate: null,
        cash_account_id: null,
        journal_entry_id: null,
        is_ignored: false,
        transaction_voucher_links: [],
      },
    ],
    booking_review_rules: [
      {
        id: 'r-1', rule_id: 'r-1', version: 1, company_id: COMPANY, accounts: ['5410'], counterparty_key: null,
        counterparty_label: null, amount_from_sek: null, vat_treatment: null, note: null,
        valid_from: '2026-10-29T00:00:00Z', created_by: 'u-1', created_at: '2026-10-29T00:00:00Z',
        revoked_at: null, revoked_by: null, revoked_reason: null,
      },
    ],
  })
  db.setTable('journal_entries', { data: null, error: TIMEOUT })
  return db
}

/** Every write the approval made, in order: the table and what it wrote. */
const writes = (db: ReturnType<typeof database>) =>
  db.calls
    .filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))
    .map((c) => ({ table: c.table, [c.method]: c.args[0] }))

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.mocked(detectBookingDuplicate).mockResolvedValue(null)
})

describe('commitPendingOperation(bulk_book_transactions): the link target cannot be read at approval', () => {
  it('puts the proposal back to pending and writes nothing else', async () => {
    const db = database()

    const result = await commitPendingOperation(db.supabase as never, 'user-1', COMPANY, stagedLink(), {
      commitMethod: 'api_key',
      actor: { type: 'api_key', label: 'Bokföringsrobot', unattendedCommitLimit: null },
    })

    expect(result).toMatchObject({ status: 'failed', code: 'UNKNOWN_ERROR', operation_status: 'pending' })
    // The claim, then its release: no rejection, no booking.
    expect(writes(db)).toEqual([
      { table: 'pending_operations', update: { status: 'committing' } },
      { table: 'pending_operations', update: { status: 'pending' } },
    ])
    expect(db.supabase.rpc).not.toHaveBeenCalled()
    // The read that failed was the hard block's, through the company.
    expect(db.findCalls('journal_entries', 'eq')).toEqual([
      ['id', JE],
      ['company_id', COMPANY],
    ])
  })
})

describe('commitPendingOperation(bulk_book_transactions): the booking template cannot be read at approval', () => {
  it('puts the proposal back to pending instead of rejecting it, and writes nothing else', async () => {
    const db = database()
    db.setTable('journal_entries', { data: [] })
    db.setTable('booking_template_library', { data: null, error: TIMEOUT })
    const op = stagedLink()
    op.params = { tx_ids: [TX], template_id: '33333333-3333-4333-8333-333333333333', mode: 'sum_per_account', entry_description: 'Bankavgifter' }

    const result = await commitPendingOperation(db.supabase as never, 'user-1', COMPANY, op, {
      commitMethod: 'api_key',
      actor: { type: 'api_key', label: 'Bokföringsrobot', unattendedCommitLimit: null },
    })

    expect(result).toMatchObject({ status: 'failed', code: 'UNKNOWN_ERROR', operation_status: 'pending' })
    expect(writes(db)).toEqual([
      { table: 'pending_operations', update: { status: 'committing' } },
      { table: 'pending_operations', update: { status: 'pending' } },
    ])
    expect(db.supabase.rpc).not.toHaveBeenCalled()
  })
})

describe('commitPendingOperation(bulk_book_transactions): the link target was reversed after the proposal', () => {
  it('closes the proposal with the reason and its code, not as an internal error', async () => {
    const db = database()
    db.setTable('journal_entries', { data: [] })
    db.setTable('booking_review_rules', { data: [] })
    db.setTable('rpc:bulk_book_transactions', {
      data: { ok: false, code: 'BULK_BOOK_JE_NOT_POSTED', details: { status: 'reversed' } },
      error: null,
    })

    const result = await commitPendingOperation(db.supabase as never, 'user-1', COMPANY, stagedLink(), {
      commitMethod: 'human_review',
      actor: { type: 'user', label: null },
    } as never)

    expect(result).toMatchObject({
      status: 'rejected',
      code: 'BULK_BOOK_VOUCHER_NOT_POSTED',
      http_status: 409,
      error: 'Bara bokförda verifikationer kan kopplas till banktransaktioner.',
    })
  })
})
