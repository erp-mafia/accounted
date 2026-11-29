/**
 * An inbox underlag booked on the person's own lines with no bank row named
 * meets the open bank row its verifikat books, as every typed verifikat does
 * (lib/reconciliation/voucher-bank-link.ts). Before, the row the bank feed
 * had brought in stayed under Att bokföra beside the verifikat that books it,
 * with Bokför next to it.
 *
 * The matcher itself is tested beside it; here: that this door hands it the
 * posted verifikat once the item is claimed, and leaves a booking against a
 * named or matched row to the door's own claim of that row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import type { SupabaseClient } from '@supabase/supabase-js'

const ENTRY_ID = '55555555-5555-4555-8555-555555555555'
const TX_ID = '11111111-1111-4111-8111-111111111111'

const { mockPost, mockClaimItem, mockMeetBankRows, order } = vi.hoisted(() => ({
  mockPost: vi.fn(),
  mockClaimItem: vi.fn(),
  mockMeetBankRows: vi.fn(),
  order: [] as string[],
}))
vi.mock('@/lib/posting/port', () => ({ postingPort: { postJournalEntry: mockPost } }))
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({ reverseOrphanedJournalEntry: vi.fn() }))
vi.mock('@/lib/documents/inbox-item-claim', () => ({ claimInboxItemOrReverseEntry: mockClaimItem }))
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({ linkOpenBankRowsToVoucher: mockMeetBankRows }))
vi.mock('@/lib/bookkeeping/voucher-warnings-guard', () => ({
  runVoucherWarningsGuard: vi.fn(async () => ({ ok: true, acknowledged: [] })),
  recordVoucherWarningsAcknowledged: vi.fn(async () => undefined),
}))
vi.mock('@/lib/bookkeeping/import-vat-base', () => ({ refuseImportVatWithoutBase: vi.fn(async () => null) }))
vi.mock('@/lib/bookkeeping/settlement-account', () => ({ resolveSettlementAccount: vi.fn(async () => '1930') }))
vi.mock('@/lib/suggestion-log/inbox', () => ({
  snapshotInboxExtraction: vi.fn(async () => null),
  recordInboxDecision: vi.fn(async () => undefined),
}))
vi.mock('@/lib/suggestion-log/record', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/suggestion-log/record')>()),
  snapshotSuggestions: vi.fn(async () => null),
  recordDecisions: vi.fn(async () => undefined),
}))
vi.mock('@/lib/core/documents/document-service', () => ({ linkToJournalEntry: vi.fn(async () => undefined) }))
vi.mock('@/lib/transactions/inbox-underlag', () => ({ propagateUnderlagForBookedTransaction: vi.fn(async () => undefined) }))
vi.mock('../inbox-pair-guard', () => ({ refuseWhenPairBooked: vi.fn(async () => null) }))
vi.mock('../inbox-companion', () => ({ followPairedReceipt: vi.fn(async () => undefined) }))

import { bookInboxItemDirectly, type BookDirectContext } from '../inbox-book-direct'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as unknown as Logger
log.child = vi.fn(() => log) as unknown as Logger['child']

/** A receipt paid by card from 1930: the bank feed brought the row in before it was booked. */
const LINES = [
  { account_number: '6110', debit_amount: 100, credit_amount: 0 },
  { account_number: '2641', debit_amount: 25, credit_amount: 0 },
  { account_number: '1930', debit_amount: 0, credit_amount: 125 },
]

function book(options: { transactionId?: string; matchedTransactionId?: string | null } = {}) {
  const mock = createTableMockSupabase({
    invoice_inbox_items: {
      data: { id: 'item-1', document_id: null, matched_transaction_id: options.matchedTransactionId ?? null, extracted_data: null },
      error: null,
    },
    transactions: (chain) =>
      chain.some((call) => call.method === 'update')
        ? { data: [{ id: TX_ID }], error: null }
        : {
            data: {
              id: TX_ID, journal_entry_id: null, reconciliation_method: null, is_ignored: false, cash_account_id: null,
              date: '2026-10-15', amount: -125, currency: 'SEK', amount_sek: null, exchange_rate: null, transaction_voucher_links: [],
            },
            error: null,
          },
  })
  const ctx = { supabase: mock.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log } as BookDirectContext
  const outcome = bookInboxItemDirectly(ctx, 'item-1', {
    ...(options.transactionId ? { transaction_id: options.transactionId } : {}),
    fiscal_period_id: '22222222-2222-4222-8222-222222222222',
    entry_date: '2026-10-15',
    description: 'Kontorsmaterial',
    lines: LINES,
  } as Parameters<typeof bookInboxItemDirectly>[2])
  return { outcome, supabase: mock.supabase }
}

beforeEach(() => {
  vi.clearAllMocks()
  order.length = 0
  mockPost.mockResolvedValue({ id: ENTRY_ID, entry_date: '2026-10-15', lines: [] })
  mockClaimItem.mockImplementation(async () => {
    order.push('claim')
    return { status: 'claimed' }
  })
  mockMeetBankRows.mockImplementation(async () => {
    order.push('bank-link')
    return { linked: 1, suggested: 0 }
  })
})

describe('bookInboxItemDirectly: an open bank row the verifikat books', () => {
  it('meets it when no bank row was named or matched, once the item is claimed', async () => {
    const { outcome, supabase } = book()
    const result = await outcome

    expect(result).toMatchObject({ ok: true, transactionId: null })
    expect(mockMeetBankRows).toHaveBeenCalledTimes(1)
    expect(mockMeetBankRows).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'user-1',
      { journalEntryId: ENTRY_ID, entryDate: '2026-10-15', lines: LINES },
      log,
    )
    // Never before the claim: a verifikat reversed for a lost claim takes no row.
    expect(order).toEqual(['claim', 'bank-link'])
  })

  it('leaves a named bank row to the door\'s own claim of it', async () => {
    const result = await book({ transactionId: TX_ID }).outcome

    expect(result).toMatchObject({ ok: true, transactionId: TX_ID })
    expect(mockMeetBankRows).not.toHaveBeenCalled()
  })

  it('leaves the row the item was already matched to to the door\'s own claim of it', async () => {
    const result = await book({ matchedTransactionId: TX_ID }).outcome

    expect(result).toMatchObject({ ok: true, transactionId: TX_ID })
    expect(mockMeetBankRows).not.toHaveBeenCalled()
  })

  it('meets nothing when another booking won the item (its verifikat is reversed)', async () => {
    mockClaimItem.mockResolvedValue({ status: 'taken' })
    const result = await book().outcome

    expect(result.ok).toBe(false)
    expect(mockMeetBankRows).not.toHaveBeenCalled()
  })
})
