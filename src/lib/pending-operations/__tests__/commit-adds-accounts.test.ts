/**
 * A proposal on a standard BAS account the chart lacked when it was staged
 * names it on its card (preview_data.will_activate_accounts). The approval
 * adds it before it books (lib/bookkeeping/accounts-on-approval.ts). It stays
 * when the booking is refused, and the answer says so
 * (added-accounts-answer.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import type { PendingOperation } from '@/types'

const { categorize, bulkBook } = vi.hoisted(() => ({ categorize: vi.fn(), bulkBook: vi.fn() }))
vi.mock('@/lib/transactions/categorize-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/categorize-core')>()),
  categorizeMatchedTransaction: (...args: unknown[]) => categorize(...args),
}))
vi.mock('@/lib/transactions/bulk-book', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/bulk-book')>()),
  bulkBookTransactions: (...args: unknown[]) => bulkBook(...args),
}))
vi.mock('@/lib/booking-review/rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/booking-review/rules')>()),
  loadActiveBookingReviewRules: vi.fn(async () => []),
}))

import { commitPendingOperation } from '../commit'

const TX = '11111111-1111-4111-8111-111111111111'
const CLAIMED = { data: { id: 'op-1', updated_at: '2026-12-16T10:00:00Z' }, error: null }

const categorizeOp = { operation_type: 'categorize_transaction', params: { transaction_id: TX, category: 'expense_other', account_override: '6990' } }
const bulkOp = {
  operation_type: 'bulk_book_transactions',
  params: {
    tx_ids: [TX],
    entry_description: 'Avgift',
    manual_lines: [
      { account_number: '6990', debit_amount: 100, credit_amount: 0, currency: 'SEK' },
      { account_number: '1930', debit_amount: 0, credit_amount: 100, currency: 'SEK' },
    ],
  },
}

function op(over: Record<string, unknown>, added: string[] = ['6990']): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    status: 'pending',
    title: 'Kategorisera: Avgift -100 SEK',
    preview_data: { lines: [{ account_number: '6990' }, { account_number: '1930' }], will_activate_accounts: added },
    result_data: null,
    actor_type: 'user',
    risk_level: 'medium',
    ...over,
  } as unknown as PendingOperation
}

/** The order of the chart writes and the booking, and a client that claims the operation. */
function setup(tables: Record<string, unknown> = {}) {
  const mock = createTableMockSupabase({
    pending_operations: CLAIMED,
    chart_of_accounts: [{ data: [] }, { data: [{ account_number: '6990' }] }],
    ...tables,
  } as never)
  const chartWrites = () => mock.calls.filter((c) => c.table === 'chart_of_accounts' && ['upsert', 'insert', 'update', 'delete'].includes(c.method)).map((c) => c.method)
  const statuses = () => (mock.payloads('pending_operations', 'update') as Array<{ status?: string }>).map((row) => row.status)
  const commit = (operation: PendingOperation) => commitPendingOperation(mock.supabase as never, 'user-1', 'company-1', operation)
  return { mock, chartWrites, statuses, commit }
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

const ADDED = 'Kontot 6990 Övriga externa kostnader lades till i kontoplanen'

describe.each([
  [
    'categorize_transaction',
    categorizeOp,
    categorize,
    { data: { journal_entry_id: 'je-1' } },
    { error: 'Perioden är låst.', errorCode: 'PERIOD_LOCKED', status: 409 },
    { error: 'Failed to create journal entry', status: 500 },
  ],
  [
    'bulk_book_transactions',
    bulkOp,
    bulkBook,
    { ok: true, data: { journal_entry_id: 'je-1' } },
    { ok: false, code: 'BULK_BOOK_PERIOD_LOCKED', messageSv: 'Perioden är låst.' },
    // The function's answer never came: it may have posted.
    { ok: false, code: 'BULK_BOOK_RPC_FAILED', details: { message: 'connection reset' } },
  ],
])('approving a %s that adds an account', (_type, over, book, booked, refused, unknown) => {
  it('adds the account first, then books, and says nothing more', async () => {
    const run = setup()
    book.mockImplementation(async () => {
      expect(run.chartWrites()).toEqual(['upsert'])
      return booked
    })
    const result = await run.commit(op(over))
    expect(result).toMatchObject({ status: 'committed', data: { journal_entry_id: 'je-1' } })
    expect(result.error).toBeUndefined()
    expect(result.data).not.toHaveProperty('added_accounts')
  })

  it('keeps the account when the booking is refused, and says both in the answer', async () => {
    const run = setup()
    book.mockResolvedValue(refused)
    const result = await run.commit(op(over))
    expect(result.status).not.toBe('committed')
    expect(result.error).toBe(`Perioden är låst. ${ADDED}, men förslaget bokfördes inte.`)
    expect(result.data).toMatchObject({
      added_accounts: ['6990'],
      message_en: expect.stringMatching(/\. Account 6990 Övriga externa kostnader was added to the chart of accounts, but the proposal was not booked\.$/),
    })
    expect(run.chartWrites()).toEqual(['upsert'])
  })

  it.each([
    ['answers with a failure of ours', () => book.mockResolvedValue(unknown)],
    ['throws', () => book.mockRejectedValue(new Error('connection reset'))],
  ])('keeps the account when the booking %s, and does not claim it was not made', async (_case, arrange) => {
    const run = setup()
    arrange()
    const result = await run.commit(op(over))
    expect(result.status).toBe('failed')
    expect(result.error).toContain(`${ADDED}.`)
    expect(result.error).not.toContain('bokfördes inte')
    expect(result.error).not.toMatch(/connection reset|Failed to/)
    expect(run.chartWrites()).toEqual(['upsert'])
  })
})

describe('approving a proposal: the account', () => {
  it('says nothing about an account another approval had added already', async () => {
    const run = setup({ chart_of_accounts: { data: [{ account_number: '6990' }] } })
    categorize.mockResolvedValue({ error: 'Perioden är låst.', status: 409 })
    expect((await run.commit(op(categorizeOp))).error).toBe('Perioden är låst.')
    expect(run.chartWrites()).toEqual([])
  })

  it('books nothing and leaves the proposal waiting when the approver may not add the account', async () => {
    const run = setup({
      chart_of_accounts: [{ data: [] }, { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } }],
    })
    expect(await run.commit(op(categorizeOp))).toMatchObject({
      status: 'failed',
      code: 'ACCOUNTS_NOT_IN_CHART',
      account_numbers: ['6990'],
      operation_status: 'pending',
    })
    expect(categorize).not.toHaveBeenCalled()
    expect(run.statuses()).toEqual(['committing', 'pending'])
  })

  it('writes nothing to the chart for a proposal whose card names no account', async () => {
    const run = setup()
    categorize.mockResolvedValue({ error: 'Perioden är låst.', status: 409 })
    await run.commit(op(categorizeOp, []))
    expect(run.mock.tables()).not.toContain('chart_of_accounts')
  })

  it('adds nothing when another approval already claimed the proposal', async () => {
    const run = setup({ pending_operations: { data: null, error: null } })
    expect(await run.commit(op(categorizeOp))).toMatchObject({ status: 'failed', http_status: 409 })
    expect(run.mock.tables()).not.toContain('chart_of_accounts')
  })
})
