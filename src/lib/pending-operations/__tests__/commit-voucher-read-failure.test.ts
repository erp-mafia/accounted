/**
 * create_voucher books through the engine, which reads the fiscal period, the
 * accounts and the voucher series before it writes the draft. The database
 * gone at one of those reads booked nothing, so the proposal keeps waiting
 * (as in commit-read-failure-keeps-pending.test.ts) instead of being closed.
 * Runs the real engine; only the database answers are made up.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const logged = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return { ...actual, createLogger: (name: string) => ({ ...actual.createLogger(name), error: logged.error, warn: vi.fn() }) }
})

const linkBankRows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/reconciliation/voucher-bank-link', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reconciliation/voucher-bank-link')>()),
  linkOpenBankRowsToVoucher: linkBankRows,
}))

import { BookkeepingDatabaseError } from '@/lib/bookkeeping/errors'
import { eventBus } from '@/lib/events/bus'
import { postingPort } from '@/lib/posting/port'
import type { PendingOperation } from '@/types'
import { commitPendingOperation } from '../commit'

const GONE = { message: 'Supabase answered HTTP 521 without JSON: 521: Web server is down' }

interface Query {
  table: string
  /** The first of insert, update, upsert and delete, else 'select'. */
  verb: string
  columns: string
  payload: unknown
}

/** A database that answers by table, and fails the queries `fails` picks. */
function database(fails: (query: Query) => boolean) {
  const queries: Query[] = []
  const answer = (query: Query, single: boolean) => {
    if (fails(query)) return { data: null, error: GONE }
    if (query.table === 'pending_operations') return { data: { id: 'op-1', updated_at: '2026-06-01T00:00:00Z' }, error: null }
    const rows: Record<string, unknown[]> = {
      fiscal_periods: [{ id: 'fp-1', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }],
      chart_of_accounts: [
        { id: 'a-1', account_number: '5410' },
        { id: 'a-2', account_number: '1930' },
      ],
    }
    const found = query.verb === 'select' ? (rows[query.table] ?? []) : []
    return { data: single ? (found[0] ?? null) : found, error: null }
  }
  const from = (table: string) => {
    const query: Query = { table, verb: 'select', columns: '', payload: undefined }
    queries.push(query)
    let single = false
    const chain: unknown = new Proxy(
      {},
      {
        get(_target, method: string) {
          if (method === 'then') {
            return (resolve: (value: unknown) => unknown) => Promise.resolve(answer(query, single)).then(resolve)
          }
          return (...args: unknown[]) => {
            if (method === 'select' && query.verb === 'select') query.columns = String(args[0] ?? '')
            if (['insert', 'update', 'upsert', 'delete'].includes(method)) {
              query.verb = method
              query.payload = args[0]
            }
            if (method === 'single' || method === 'maybeSingle') single = true
            return chain
          }
        },
      },
    )
    return chain
  }
  return { supabase: { from, rpc: async () => ({ data: null, error: null }) }, queries }
}

function voucher(params: Record<string, unknown> = {}): PendingOperation {
  return {
    id: 'op-1',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'create_voucher',
    status: 'pending',
    title: 'test',
    params: {
      entry_date: '2026-05-04',
      description: 'Kontorsmaterial',
      fiscal_period_id: 'fp-1',
      lines: [
        { account_number: '5410', debit_amount: 100, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 100 },
      ],
      ...params,
    },
    preview_data: {},
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-06-01T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-06-01T00:00:00Z',
  } as unknown as PendingOperation
}

const statusesOf = (queries: Query[]) =>
  queries
    .filter((query) => query.table === 'pending_operations' && query.verb === 'update')
    .map((query) => (query.payload as { status?: string }).status)

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: create_voucher when the database is gone', () => {
  it.each([
    {
      name: 'the period the voucher names',
      fails: (query: Query) => query.table === 'fiscal_periods' && query.columns.includes('period_start'),
      op: voucher(),
    },
    {
      name: 'the period looked up from the date',
      fails: (query: Query) => query.table === 'fiscal_periods' && query.columns === 'id',
      op: voucher({ fiscal_period_id: undefined }),
    },
    {
      name: 'the accounts',
      fails: (query: Query) => query.table === 'chart_of_accounts' && query.columns === 'id, account_number',
      op: voucher(),
    },
    {
      name: 'the voucher series',
      fails: (query: Query) =>
        query.table === 'company_settings' && query.columns === 'default_voucher_series_per_source_type',
      op: voucher(),
    },
    {
      name: 'the underlag',
      fails: (query: Query) => query.table === 'invoice_inbox_items',
      op: voucher({ inbox_item_id: '11111111-1111-4111-8111-111111111111' }),
    },
    {
      name: 'an opening balance already there',
      fails: (query: Query) => query.table === 'journal_entries' && query.verb === 'select',
      op: voucher({
        entry_date: '2026-01-01',
        is_opening_balance: true,
        lines: [
          { account_number: '1930', debit_amount: 100, credit_amount: 0 },
          { account_number: '2081', debit_amount: 0, credit_amount: 100 },
        ],
      }),
    },
  ])('keeps the proposal pending when the read of $name fails', async ({ fails, op }) => {
    const { supabase, queries } = database(fails)

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', op)

    expect(result).toMatchObject({ status: 'failed', code: 'TRANSIENT_ERROR', http_status: 503, operation_status: 'pending' })
    expect(statusesOf(queries)).toEqual(['committing', 'pending'])
    expect(queries.some((query) => query.table === 'journal_entries' && query.verb !== 'select')).toBe(false)
  })

  it('does not call the proposal pending when handing it back failed too', async () => {
    const { supabase } = database(
      (query) =>
        (query.table === 'fiscal_periods' && query.columns.includes('period_start')) ||
        (query.table === 'pending_operations' && (query.payload as { status?: string } | undefined)?.status === 'pending'),
    )

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', voucher())

    expect(result).toMatchObject({ status: 'failed', code: 'TRANSIENT_ERROR', http_status: 503 })
    expect(result.operation_status).toBeUndefined()
    expect(logged.error).toHaveBeenCalledWith(
      'failed to release pending_operation to pending (left in committing)',
      GONE,
      expect.objectContaining({ pendingOperationId: 'op-1', executorErrorCode: 'TRANSIENT_ERROR' }),
    )
  })

  it('does not hand the proposal back when the same read fails after the verifikat is posted', async () => {
    const { supabase, queries } = database(() => false)
    const post = vi
      .spyOn(postingPort, 'postJournalEntry')
      .mockResolvedValue({ id: 'je-1', voucher_number: 1, voucher_series: 'A' } as never)
    linkBankRows.mockRejectedValueOnce(new BookkeepingDatabaseError('resolve_account_ids', GONE.message))

    try {
      const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', voucher())

      expect(post).toHaveBeenCalledTimes(1)
      expect(linkBankRows).toHaveBeenCalledTimes(1)
      expect(result.operation_status).toBe('rejected')
      expect(statusesOf(queries)).not.toContain('pending')
    } finally {
      post.mockRestore()
    }
  })

  it('does not hand the proposal back once the draft may have been written', async () => {
    const { supabase, queries } = database((query) => query.table === 'journal_entries' && query.verb === 'insert')

    const result = await commitPendingOperation(supabase as never, 'user-1', 'company-1', voucher())

    expect(result).toMatchObject({ status: 'failed', operation_status: 'rejected' })
    expect(statusesOf(queries)).toEqual(['committing', 'rejected'])
  })

  it('logs a refusal that could not be written, since the row then stays in committing', async () => {
    const { supabase } = database(
      (query) =>
        (query.table === 'journal_entries' && query.verb === 'insert') ||
        (query.table === 'pending_operations' && (query.payload as { status?: string } | undefined)?.status === 'rejected'),
    )

    await commitPendingOperation(supabase as never, 'user-1', 'company-1', voucher())

    expect(logged.error).toHaveBeenCalledWith(
      'failed to mark pending_operation rejected (left in committing)',
      GONE,
      expect.objectContaining({ pendingOperationId: 'op-1', operationType: 'create_voucher' }),
    )
  })
})
