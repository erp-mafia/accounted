/**
 * A booking learns what it teaches (the mapping rule, the counterparty
 * template) before it answers, inside its own request. A learning write that
 * stalls (a lock wait, a slow statement) holds that booking alone: the next
 * booking of the same company, on the same instance, does not wait for it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

const { upsert } = vi.hoisted(() => ({ upsert: vi.fn() }))

vi.mock('@/lib/bookkeeping/transaction-entries', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/transaction-entries')>()),
  createTransactionJournalEntry: vi.fn(async (_s: unknown, _c: unknown, _u: unknown, tx: { id: string; date: string }) => ({
    id: `je-${tx.id}`,
    entry_date: tx.date,
    lines: [],
  })),
}))
vi.mock('@/lib/transactions/booking-duplicate-detection', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/booking-duplicate-detection')>()),
  detectBookingDuplicate: async () => null,
}))
vi.mock('@/lib/suggestion-log/record', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/suggestion-log/record')>()),
  snapshotSuggestions: async (_s: unknown, companyId: string) => ({ companyId, byTransaction: new Map() }),
  recordDecisions: async () => undefined,
}))
vi.mock('@/lib/bookkeeping/account-validation', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/account-validation')>()),
  findUnresolvableAccounts: async () => [],
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: async () => ({ locked: false }) }))
vi.mock('@/lib/transactions/inbox-underlag', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/inbox-underlag')>()),
  propagateUnderlagForBookedTransaction: async () => undefined,
}))
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOtherAccountRows: async () => ({ linked: 0, suggested: 0 }),
}))
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  upsertCounterpartyTemplate: upsert,
}))
vi.mock('@/lib/bookkeeping/mapping-engine', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/mapping-engine')>()),
  saveUserMappingRule: async () => undefined,
}))

import { categorizeMatchedTransaction } from '../categorize-core'
import { eventBus } from '@/lib/events'

/** One request's client for one bank row of the company. */
function ledger(companyId: string, txId: string) {
  const row = {
    id: txId,
    company_id: companyId,
    date: '2026-05-12',
    amount: -1250,
    currency: 'SEK',
    amount_sek: -1250,
    exchange_rate: 1,
    description: 'KONTORSBOLAGET',
    merchant_name: 'Kontorsbolaget',
    cash_account_id: null,
    document_id: null,
    journal_entry_id: null,
    transaction_voucher_links: [],
  }
  // The row by id; the compare-and-set link answers the booked row.
  const transactions: TableMockResolver = (calls) =>
    calls.some((c) => c.method === 'update') ? { data: [{ ...row, journal_entry_id: `je-${txId}` }] } : { data: row }
  return createTableMockSupabase({
    transactions,
    journal_entries: { data: null },
    company_settings: { data: { entity_type: 'aktiebolag', fiscal_year_start_month: 1, vat_registered: true } },
    cash_accounts: { data: [] },
    fiscal_periods: { data: [{ id: 'fp-1' }] },
  }).supabase
}

const book = (companyId: string, txId: string) =>
  categorizeMatchedTransaction(ledger(companyId, txId) as never, 'user-1', companyId, txId, { category: 'expense_office' })

/** 'answered' when the booking answers within `ms`, else 'held'. */
async function within<T>(booking: Promise<T>, ms: number): Promise<'answered' | 'held'> {
  return Promise.race([
    booking.then(() => 'answered' as const),
    new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), ms)),
  ])
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  upsert.mockResolvedValue(undefined)
})

describe('categorizeTransaction: a stalled learning holds its own booking only', () => {
  it('books and learns the counterparty template before it answers', async () => {
    expect(await book('company-a', 'tx-1')).toMatchObject({ data: { journal_entry_id: 'je-tx-1' } })
    expect(upsert).toHaveBeenCalledTimes(1)
  })

  it("answers a second booking of the company while the first booking's learning stalls", async () => {
    upsert.mockImplementationOnce(() => new Promise(() => {}))
    // The first booking waits for its own learning, as a booking always has.
    expect(await within(book('company-b', 'tx-1'), 300)).toBe('held')
    // The next booking of the same company, on the same instance, does not.
    expect(await within(book('company-b', 'tx-2'), 500)).toBe('answered')
    expect(upsert).toHaveBeenCalledTimes(2)
  })
})
