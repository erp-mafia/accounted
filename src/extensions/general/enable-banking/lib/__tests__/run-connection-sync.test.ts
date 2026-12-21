/**
 * runConnectionSync is the one sync behind "Synka nu", the initial backfill,
 * the agent-triggered sync and the cron. These pin what every door now
 * shares: the SIE-overlap guard, the fetch options, the totals and dates, the
 * post-sync sweep and the persisted result.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase, withImportedEntries } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { StoredAccount } from '../../types'

vi.mock('../sync', () => ({ syncAccountTransactions: vi.fn() }))
vi.mock('@/lib/bank-sync/persist-sync-result', () => ({ persistBankSyncResult: vi.fn() }))
vi.mock('@/lib/reconciliation/unattended-sweep', () => ({
  runUnattendedReconciliationSweep: vi.fn(),
  toSweepSummary: vi.fn(() => ({ summary: true })),
}))
vi.mock('@/lib/events/bus', () => ({ eventBus: { emit: vi.fn() } }))
const errorLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
vi.mock('@/lib/logger', () => ({ createLogger: () => errorLog }))
const serviceRpc = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => ({ rpc: serviceRpc }) }))

import { syncAccountTransactions } from '../sync'
import { persistBankSyncResult } from '@/lib/bank-sync/persist-sync-result'
import { runUnattendedReconciliationSweep } from '@/lib/reconciliation/unattended-sweep'
import { eventBus } from '@/lib/events/bus'
import { INITIAL_SYNC_TIMEOUT } from '@/lib/bank-sync/initial-sync-error'
import { runConnectionSync, type ConnectionSyncInput } from '../run-connection-sync'

const mockSync = vi.mocked(syncAccountTransactions)
const mockPersist = vi.mocked(persistBankSyncResult)
const mockSweep = vi.mocked(runUnattendedReconciliationSweep)
const mockEmit = vi.mocked(eventBus.emit)

const ACCOUNTS = [
  { uid: 'acc-1', ledger_account: '1930' },
  { uid: 'acc-2', ledger_account: '1931' },
] as unknown as StoredAccount[]

function input(supabase: unknown, overrides: Partial<ConnectionSyncInput> = {}): ConnectionSyncInput {
  return {
    supabase: supabase as SupabaseClient,
    companyId: 'company-1',
    userId: 'user-1',
    connection: { id: 'conn-1', session_id: 'session-1', bank_name: null },
    accounts: ACCOUNTS,
    fromDate: '2026-07-01',
    toDate: '2026-10-01',
    lookbackDays: 92,
    startedAt: '2026-10-01T10:00:00.000Z',
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  }
}

const result = (overrides: Record<string, unknown> = {}) => ({
  imported: 2,
  duplicates: 1,
  errors: 0,
  requestedFromDate: '2026-07-01',
  historyNarrowed: false,
  ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  mockSweep.mockResolvedValue({ applied: 3, skippedBelowThreshold: 1, accounts: [] } as never)
})

describe('runConnectionSync', () => {
  it('fetches every account with the deepest history for a long window and persists the result', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync
      .mockResolvedValueOnce(result({ returnedMinBookingDate: '2026-07-03', returnedMaxBookingDate: '2026-09-30' }) as never)
      .mockResolvedValueOnce(result({ imported: 5, returnedMinBookingDate: '2026-07-02', returnedMaxBookingDate: '2026-09-29' }) as never)

    const outcome = await runConnectionSync(input(supabase))

    expect(mockSync).toHaveBeenCalledTimes(2)
    expect(mockSync).toHaveBeenCalledWith(
      supabase, 'company-1', 'user-1', 'conn-1', ACCOUNTS[0], '2026-07-01', '2026-10-01', undefined,
      { strategy: 'longest' },
    )
    expect(outcome).toMatchObject({
      imported: 7,
      duplicates: 2,
      returnedMin: '2026-07-02',
      returnedMax: '2026-09-30',
      historyFrom: null,
      sieOverlap: false,
      autoMatched: 0,
    })
    expect(mockSweep).not.toHaveBeenCalled()
    expect(mockPersist).toHaveBeenCalledWith(supabase, expect.objectContaining({
      companyId: 'company-1',
      connectionId: 'conn-1',
      sessionId: 'session-1',
      startedAt: '2026-10-01T10:00:00.000Z',
      accounts: ACCOUNTS,
    }))
    expect(mockPersist.mock.calls[0][1]).not.toHaveProperty('initialSync')
  })

  it('treats an unanswered SIE overlap check as an overlap: no auto-categorization, the sweep runs, and it is an error', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }, bank_connections: { data: null } })
    mockSync.mockResolvedValue(result() as never)

    const outcome = await runConnectionSync(input(supabase, { lookbackDays: 7 }))

    expect(outcome.sieOverlap).toBe(true)
    expect(mockSync.mock.calls[0][8]).toEqual({ skipAutoCategorization: true })
    expect(mockSweep).toHaveBeenCalled()
    expect(errorLog.error).toHaveBeenCalledWith('SIE overlap check failed: treating the window as covered by an import', expect.objectContaining({ connectionId: 'conn-1', companyId: 'company-1', code: '57014' }))
  })

  it('keeps the default strategy for a short incremental window', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync.mockResolvedValue(result() as never)

    await runConnectionSync(input(supabase, { lookbackDays: 7 }))

    expect(mockSync.mock.calls[0][8]).toEqual({})
  })

  it("hands the connection's bank to every account read, so Nordea's card holds stay out (crm#2076)", async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync.mockResolvedValue(result() as never)

    await runConnectionSync(input(supabase, { lookbackDays: 7, connection: { id: 'conn-1', session_id: 'session-1', bank_name: 'Nordea' } }))

    expect(mockSync.mock.calls.map((call) => call[8])).toEqual([{ bankName: 'Nordea' }, { bankName: 'Nordea' }])
  })

  it('hands the person who asked to every account read, and nobody when none did', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync.mockResolvedValue(result() as never)
    const signer = { personalNumber: null, ipAddress: '203.0.113.7', userAgent: 'Mozilla/5.0 test' }

    await runConnectionSync(input(supabase, { lookbackDays: 7, signer }))
    expect(mockSync.mock.calls[0][8]).toEqual({ signer })
    expect(mockSync.mock.calls[1][8]).toEqual({ signer })

    mockSync.mockClear()
    await runConnectionSync(input(supabase, { lookbackDays: 7 }))
    expect(mockSync.mock.calls[0][8]).toEqual({})
  })

  it('records the window and what the bank returned on a first sync', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync.mockResolvedValue(result({ returnedMinBookingDate: '2026-07-05', returnedMaxBookingDate: '2026-09-30' }) as never)

    await runConnectionSync(input(supabase, { firstSync: true, lookbackDays: 7 }))

    expect(mockSync.mock.calls[0][8]).toEqual({ strategy: 'longest' })
    expect(mockPersist.mock.calls[0][1].initialSync).toEqual({
      requestedFrom: '2026-07-01',
      returnedMin: '2026-07-05',
      returnedMax: '2026-09-30',
      lookbackDays: 7,
    })
  })

  // PH 195: Enable Banking answered a Swedbank account's first import with
  // 100 pages of empty transactions, each with a continuation key. The read
  // stopped at the cap, and the first import was stamped complete with
  // nothing in it, so it was never asked for again.
  it('leaves a first sync the bank had not finished owed, storing what came', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    const log = { info: vi.fn(), warn: vi.fn() }
    mockSync
      .mockResolvedValueOnce(result({ imported: 0, duplicates: 0, truncated: true }) as never)
      .mockResolvedValueOnce(result({ returnedMinBookingDate: '2026-07-05', returnedMaxBookingDate: '2026-09-30' }) as never)

    const outcome = await runConnectionSync(input(supabase, { firstSync: true, log }))

    expect(outcome.truncated).toBe(true)
    expect(outcome.imported).toBe(2)
    // The rows and balances are persisted, the first import is not completed.
    expect(mockPersist).toHaveBeenCalledTimes(1)
    expect(mockPersist.mock.calls[0][1]).not.toHaveProperty('initialSync')
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('window is incomplete'),
      expect.objectContaining({ connectionId: 'conn-1', firstSync: true }),
    )
  })

  it('reports an incremental sync read to its end as not truncated', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync.mockResolvedValue(result() as never)

    const outcome = await runConnectionSync(input(supabase, { lookbackDays: 7 }))

    expect(outcome.truncated).toBe(false)
    expect(outcome.notBooked).toBe(0)
    expect(outcome.otherCurrency).toBe(0)
  })

  // PH 221: a bank that sent only unbooked entries imported nothing; the
  // count of what it sent is what lets the sync say why.
  it('sums the entries the banks sent but have not booked', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync
      .mockResolvedValueOnce(result({ imported: 0, duplicates: 0, notBooked: 2 }) as never)
      .mockResolvedValueOnce(result({ notBooked: 1 }) as never)

    const outcome = await runConnectionSync(input(supabase, { lookbackDays: 7 }))

    expect(outcome.notBooked).toBe(3)
  })

  // crm#1767: rows in another currency than their account are set aside, not
  // a failed sync; the count is what lets an empty sync say why.
  it('sums the entries set aside as another currency than their account', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync
      .mockResolvedValueOnce(result({ imported: 0, duplicates: 0, otherCurrency: 4 }) as never)
      .mockResolvedValueOnce(result() as never)

    const outcome = await runConnectionSync(input(supabase, { lookbackDays: 7 }))

    expect(outcome.otherCurrency).toBe(4)
    expect(outcome.errors).toBe(0)
  })

  it('links instead of booking over a completed SIE import, sweeping from the oldest returned date', async () => {
    const { supabase, payloads } = createTableMockSupabase({
      sie_imports: { data: { id: 'sie-1' } },
      bank_connections: { data: null },
    })
    mockSync.mockResolvedValue(result({ returnedMinBookingDate: '2026-06-20' }) as never)

    const outcome = await runConnectionSync(input(supabase))

    expect(mockSync.mock.calls[0][8]).toEqual({ skipAutoCategorization: true, strategy: 'longest' })
    // The fetched accounts only, from the oldest date the bank returned.
    expect(mockSweep).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', {
      dateFrom: '2026-06-20',
      dateTo: '2026-10-01',
      ledgerAccounts: ['1930', '1931'],
    })
    expect(payloads('bank_connections', 'update')).toEqual([{ last_sie_sweep: { summary: true } }])
    expect(outcome).toMatchObject({ sieOverlap: true, autoMatched: 3 })
  })

  it('hands a sweep that did not finish to the retry of the import that covers the window', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: { id: 'sie-1' } }, bank_connections: { data: null } })
    mockSync.mockResolvedValue(result({ returnedMinBookingDate: '2026-06-20' }) as never)
    mockSweep.mockResolvedValue({ accounts: [], applied: 0, errors: 1, skippedBelowThreshold: 0, suggested: 0, unmatched: 0, matchedTransactionIds: [], failedAccounts: 1 })
    serviceRpc.mockResolvedValue({ data: true, error: null })

    const outcome = await runConnectionSync(input(supabase))

    expect(serviceRpc).toHaveBeenCalledWith('reopen_sie_import_bank_sweep', { p_company_id: 'company-1', p_import_id: 'sie-1' })
    expect(outcome).toMatchObject({ sieOverlap: true })
  })

  describe('a register that mails its days as SIE files (no migration: lib/import/sie-mail-proposal.ts)', () => {
    /** A completed import of a mailed file and its one posted verifikat, on `account` and `day`. */
    const books = (account: string, day: string) => createRowsMockSupabase(withImportedEntries({
      sie_imports: [{
        id: 'mailed-1', company_id: 'company-1', status: 'completed', job_state: 'completed', job_kind: 'import',
        mailed_file: true, fiscal_year_end: '2026-12-31',
      }],
      journal_entries: [{
        id: 'k1', company_id: 'company-1', source_type: 'import', import_batch_id: 'mailed-1', status: 'posted', entry_date: day,
      }],
      journal_entry_lines: [
        { id: 'l1', journal_entry_id: 'k1', account_number: account },
        { id: 'l2', journal_entry_id: 'k1', account_number: '3001' },
      ],
      bank_connections: [],
    }))

    it('links instead of booking where its verifikat book an account read, in the window', async () => {
      const { supabase } = books('1930', '2026-08-01')
      mockSync.mockResolvedValue(result() as never)

      const outcome = await runConnectionSync(input(supabase))

      expect(mockSync.mock.calls[0][8]).toEqual({ skipAutoCategorization: true, strategy: 'longest' })
      expect(mockSweep).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', expect.objectContaining({
        dateFrom: '2026-07-01', dateTo: '2026-10-01', ledgerAccounts: ['1930', '1931'],
      }))
      expect(outcome.sieOverlap).toBe(true)
    })

    it('is no import of the year: on another account, or outside the window, the rows are read as without one', async () => {
      for (const [account, day] of [['1910', '2026-08-01'], ['1930', '2026-06-30']]) {
        vi.clearAllMocks()
        const { supabase } = books(account, day)
        mockSync.mockResolvedValue(result() as never)

        const outcome = await runConnectionSync(input(supabase))

        expect(mockSync.mock.calls[0][8]).toEqual({ strategy: 'longest' })
        expect(mockSweep).not.toHaveBeenCalled()
        expect(outcome.sieOverlap).toBe(false)
      }
    })

    it('treats an unanswered check as an overlap, and says so', async () => {
      const { supabase } = createTableMockSupabase({
        sie_imports: { data: null },
        imported_entries: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
        bank_connections: { data: null },
      })
      mockSync.mockResolvedValue(result() as never)

      const outcome = await runConnectionSync(input(supabase))

      expect(outcome.sieOverlap).toBe(true)
      expect(mockSync.mock.calls[0][8]).toEqual({ skipAutoCategorization: true, strategy: 'longest' })
      expect(errorLog.error).toHaveBeenCalledWith('mailed SIE file overlap check failed: treating the window as covered by its verifikat',
        expect.objectContaining({ companyId: 'company-1' }))
    })
  })

  it('stores a viewer sync raw: no categorising and no sweep', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: { id: 'sie-1' } } })
    mockSync.mockResolvedValue(result() as never)

    await runConnectionSync(input(supabase, { rawInsertOnly: true }))

    expect(mockSync.mock.calls[0][8]).toEqual({ skipAutoCategorization: true, rawInsertOnly: true, strategy: 'longest' })
    expect(mockSweep).not.toHaveBeenCalled()
  })

  it('still persists the sync when the sweep fails', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: { id: 'sie-1' } } })
    mockSync.mockResolvedValue(result() as never)
    mockSweep.mockRejectedValue(new Error('sweep down'))

    const outcome = await runConnectionSync(input(supabase))

    expect(outcome.autoMatched).toBe(0)
    expect(mockPersist).toHaveBeenCalled()
  })

  it('names the date every account is complete from when a bank narrowed the window', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync
      .mockResolvedValueOnce(result({ historyNarrowed: true, effectiveFromDate: '2026-08-01' }) as never)
      .mockResolvedValueOnce(result({ historyNarrowed: true, effectiveFromDate: '2026-08-15' }) as never)

    const outcome = await runConnectionSync(input(supabase))

    expect(outcome.historyFrom).toBe('2026-08-15')
  })

  it('gives up on a slow bank with the initial-sync timeout and persists nothing', async () => {
    vi.useFakeTimers()
    try {
      const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
      mockSync.mockReturnValue(new Promise(() => {}) as never)

      const run = runConnectionSync(input(supabase, { fetchTimeoutMs: 60_000 }))
      const expectation = expect(run).rejects.toThrow(INITIAL_SYNC_TIMEOUT)
      await vi.advanceTimersByTimeAsync(60_000)
      await expectation
      expect(mockPersist).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('throws a fetch failure to the door, unpersisted', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync.mockRejectedValue(new Error('bank down'))

    await expect(runConnectionSync(input(supabase))).rejects.toThrow('bank down')
    expect(mockPersist).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })
})

/** The rows the mock database holds, answered for the ids a read asks for. */
function storedRows(rows: { id: string }[]) {
  return (chainCalls: { method: string; args: unknown[] }[]) => {
    const ids = chainCalls.find((c) => c.method === 'in')?.args[1] as string[] | undefined
    return { data: rows.filter((row) => ids?.includes(row.id)) }
  }
}

describe('runConnectionSync: transaction.synced', () => {
  const ROWS = [{ id: 'tx-1' }, { id: 'tx-2' }, { id: 'tx-3' }]

  it('announces the rows every account inserted, once, read by their ids after the persist', async () => {
    const { supabase, findCalls } = createTableMockSupabase({ sie_imports: { data: null }, transactions: storedRows(ROWS) })
    mockSync
      .mockResolvedValueOnce(result({ imported: 2, transactionIds: ['tx-1', 'tx-2'] }) as never)
      .mockResolvedValueOnce(result({ imported: 1, transactionIds: ['tx-3'] }) as never)
    mockEmit.mockImplementationOnce(async () => {
      // The rows are announced as the persisted sync left them.
      expect(mockPersist).toHaveBeenCalledTimes(1)
    })

    await runConnectionSync(input(supabase))

    expect(mockEmit).toHaveBeenCalledTimes(1)
    expect(mockEmit).toHaveBeenCalledWith({
      type: 'transaction.synced',
      payload: { transactions: ROWS, userId: 'user-1', companyId: 'company-1' },
    })
    expect(findCalls('transactions', 'eq')).toEqual([['company_id', 'company-1']])
  })

  it('announces nothing when no account inserted a row', async () => {
    const { supabase, tables } = createTableMockSupabase({ sie_imports: { data: null } })
    mockSync.mockResolvedValue(result({ imported: 0, duplicates: 4, transactionIds: [] }) as never)

    await runConnectionSync(input(supabase))

    expect(mockEmit).not.toHaveBeenCalled()
    expect(tables()).not.toContain('transactions')
  })

  it('announces nothing for a viewer, whose rows are stored raw', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null }, transactions: storedRows(ROWS) })
    mockSync.mockResolvedValue(result({ transactionIds: ['tx-1'] }) as never)

    await runConnectionSync(input(supabase, { rawInsertOnly: true }))

    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('announces nothing when the persist refuses the result', async () => {
    const { supabase } = createTableMockSupabase({ sie_imports: { data: null }, transactions: storedRows(ROWS) })
    mockSync.mockResolvedValue(result({ transactionIds: ['tx-1'] }) as never)
    mockPersist.mockRejectedValueOnce(new Error('obsolete'))

    await expect(runConnectionSync(input(supabase))).rejects.toThrow('obsolete')
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('reads a large first import in chunks and still announces it once', async () => {
    const many = Array.from({ length: 450 }, (_, i) => ({ id: `tx-${i}` }))
    const { supabase, findCalls } = createTableMockSupabase({ sie_imports: { data: null }, transactions: storedRows(many) })
    mockSync.mockResolvedValue(result({ imported: 450, transactionIds: many.map((row) => row.id) }) as never)

    await runConnectionSync(input(supabase, { accounts: [ACCOUNTS[0]] }))

    expect(findCalls('transactions', 'in').map((args) => (args[1] as string[]).length)).toEqual([200, 200, 50])
    expect(mockEmit).toHaveBeenCalledTimes(1)
    expect(mockEmit.mock.calls[0][0]).toMatchObject({ payload: { transactions: many } })
  })

  it('keeps the sync when the rows cannot be read back: logged, not announced, not thrown', async () => {
    const { supabase } = createTableMockSupabase({
      sie_imports: { data: null },
      transactions: { data: null, error: { message: 'read failed' } },
    })
    const log = { info: vi.fn(), warn: vi.fn() }
    mockSync.mockResolvedValue(result({ transactionIds: ['tx-1'] }) as never)

    const outcome = await runConnectionSync(input(supabase, { log }))

    expect(outcome.imported).toBe(4)
    expect(mockEmit).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('not announced'),
      expect.objectContaining({ connectionId: 'conn-1', message: 'read failed' }),
    )
  })
})
