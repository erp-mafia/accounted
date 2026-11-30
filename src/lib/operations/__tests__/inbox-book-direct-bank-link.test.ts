/**
 * An inbox underlag booked on the person's own lines with no bank row named
 * meets the open bank row its verifikat books, as every typed verifikat does
 * (lib/reconciliation/voucher-bank-link.ts). Before, the row the bank feed
 * had brought in stayed under Att bokföra beside the verifikat that books it,
 * with Bokför next to it.
 *
 * Booked against a named or matched row, the door claims that row, and the
 * verifikat's lines on other bank-fed accounts (one leg of a transfer between
 * own accounts) meet those accounts' open rows (linkOtherAccountRows), as on
 * every booking of a bank row.
 *
 * The matcher itself is tested beside it; here: that this door hands it the
 * posted verifikat once the item is claimed, and which of the two.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import type { SupabaseClient } from '@supabase/supabase-js'

const ENTRY_ID = '55555555-5555-4555-8555-555555555555'
const TX_ID = '11111111-1111-4111-8111-111111111111'

const { mockPost, mockClaimItem, mockMeetBankRows, mockMeetOtherRows } = vi.hoisted(() => ({
  mockPost: vi.fn(),
  mockClaimItem: vi.fn(),
  mockMeetBankRows: vi.fn(),
  mockMeetOtherRows: vi.fn(),
}))
vi.mock('@/lib/posting/port', () => ({ postingPort: { postJournalEntry: mockPost } }))
vi.mock('@/lib/bookkeeping/cancel-orphaned-entry', () => ({ reverseOrphanedJournalEntry: vi.fn() }))
vi.mock('@/lib/documents/inbox-item-claim', () => ({ claimInboxItemOrReverseEntry: mockClaimItem }))
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOpenBankRowsToVoucher: mockMeetBankRows,
  linkOtherAccountRows: mockMeetOtherRows,
}))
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

function book(options: { transactionId?: string; matchedTransactionId?: string | null; rowTaken?: boolean } = {}) {
  const mock = createTableMockSupabase({
    invoice_inbox_items: {
      data: { id: 'item-1', document_id: null, matched_transaction_id: options.matchedTransactionId ?? null, extracted_data: null },
      error: null,
    },
    transactions: (chain) =>
      chain.some((call) => call.method === 'update')
        ? { data: options.rowTaken ? [] : [{ id: TX_ID }], error: null }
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
  mockPost.mockResolvedValue({ id: ENTRY_ID, entry_date: '2026-10-15', lines: [] })
  mockClaimItem.mockResolvedValue({ status: 'claimed' })
  mockMeetBankRows.mockResolvedValue({ linked: 1, suggested: 0 })
  mockMeetOtherRows.mockResolvedValue({ linked: 1, suggested: 0 })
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
    expect(mockClaimItem).toHaveBeenCalledTimes(1)
    expect(mockClaimItem.mock.invocationCallOrder[0]).toBeLessThan(mockMeetBankRows.mock.invocationCallOrder[0])
    expect(mockMeetOtherRows).not.toHaveBeenCalled()
  })

  it.each([
    ['a named bank row', { transactionId: TX_ID }],
    ['the row the item was already matched to', { matchedTransactionId: TX_ID }],
  ])('claims %s, and its other bank-fed accounts meet their open rows once the item is claimed', async (_row, options) => {
    const { outcome, supabase } = book(options)
    const result = await outcome

    expect(result).toMatchObject({ ok: true, transactionId: TX_ID })
    expect(mockMeetBankRows).not.toHaveBeenCalled()
    // The claimed row holds the line on its own account (1930), left out.
    expect(mockMeetOtherRows).toHaveBeenCalledTimes(1)
    expect(mockMeetOtherRows).toHaveBeenCalledWith(
      supabase,
      'company-1',
      'user-1',
      { journalEntryId: ENTRY_ID, entryDate: '2026-10-15', lines: LINES },
      ['1930'],
      log,
    )
    expect(mockClaimItem.mock.invocationCallOrder[0]).toBeLessThan(mockMeetOtherRows.mock.invocationCallOrder[0])
  })

  it('meets nothing when another booking won the bank row (its verifikat is reversed)', async () => {
    const result = await book({ transactionId: TX_ID, rowTaken: true }).outcome

    expect(result.ok).toBe(false)
    expect(mockClaimItem).not.toHaveBeenCalled()
    expect(mockMeetBankRows).not.toHaveBeenCalled()
    expect(mockMeetOtherRows).not.toHaveBeenCalled()
  })

  it.each([
    ['no bank row', {}],
    ['a named bank row', { transactionId: TX_ID }],
  ])('meets nothing when another booking won the item (its verifikat is reversed), with %s', async (_row, options) => {
    mockClaimItem.mockResolvedValue({ status: 'taken' })
    const result = await book(options).outcome

    expect(result.ok).toBe(false)
    expect(mockMeetBankRows).not.toHaveBeenCalled()
    expect(mockMeetOtherRows).not.toHaveBeenCalled()
  })
})
