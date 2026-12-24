import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { LEDGER_BALANCE_STATUSES, findOpeningBalanceFloor, sumAccountBalance } from '../gl-balance'

/**
 * The line read, for a company whose ledger summaries are not built yet: the
 * readiness answer, then the two-step entry-lines fetch
 * (lib/bookkeeping/entry-lines.ts), parent entries first, then the bare lines
 * keyed by journal_entry_id.
 */
function enqueueLineRead(
  enqueue: (r: { data?: unknown; error?: unknown }) => void,
  rows: Array<{ debit_amount: number; credit_amount: number }>,
) {
  enqueue({ data: false })
  enqueue({ data: rows.length ? [{ id: 'entry-1' }] : [] })
  if (rows.length === 0) return
  enqueue({
    data: rows.map((r, i) => ({ id: `line-${i}`, journal_entry_id: 'entry-1', ...r })),
  })
}

/** The summary read: the readiness answer, then the account's day rows. */
function enqueueSummaryRead(
  enqueue: (r: { data?: unknown; error?: unknown }) => void,
  rows: Array<{ entry_date: string; slot?: number; debit: number | string; credit: number | string }>,
) {
  enqueue({ data: true })
  enqueue({ data: rows.map((r) => ({ fiscal_period_id: 'fp-2026', slot: 0, ...r })) })
}

describe('sumAccountBalance', () => {
  beforeEach(() => vi.clearAllMocks())

  describe('from the ledger summaries, once they are built', () => {
    it('sums debit - credit over the day rows, every writer slot of a day included', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueueSummaryRead(enqueue, [
        { entry_date: '2026-03-12', debit: '1000.00', credit: '0' },
        // A second writer's slot on the same day, not compacted yet.
        { entry_date: '2026-03-12', slot: 4711, debit: '0', credit: '250.50' },
        { entry_date: '2026-05-02', debit: '0.25', credit: '0.25' },
      ])

      const sum = await sumAccountBalance(supabase as never, 'company-1', '1630', { cutoffDate: '2026-08-20' })

      expect(sum).toBe(749.5)
      expect(supabase.rpc).toHaveBeenCalledWith('ledger_account_days_ready', { p_company_id: 'company-1' })
      expect(findCalls('ledger_account_days', 'eq')).toEqual([
        ['company_id', 'company-1'],
        ['account_number', '1630'],
      ])
      expect(findCalls('ledger_account_days', 'lte')).toEqual([['entry_date', '2026-08-20']])
      // One statement, one snapshot: never paged (see the next test but one).
      expect(findCalls('ledger_account_days', 'range')).toEqual([[0, 999]])
      // Never the verifikat of the company one by one.
      expect(supabase.from).not.toHaveBeenCalledWith('journal_entries')
      expect(supabase.from).not.toHaveBeenCalledWith('journal_entry_lines')
    })

    it('bounds the days like the line read: fromDate inclusive, beforeDate exclusive', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueueSummaryRead(enqueue, [{ entry_date: '2025-01-03', debit: 10, credit: 0 }])

      const sum = await sumAccountBalance(supabase as never, 'company-1', '1930', {
        fromDate: '2025-01-01',
        beforeDate: '2025-01-17',
      })

      expect(sum).toBe(10)
      expect(findCalls('ledger_account_days', 'gte')).toEqual([['entry_date', '2025-01-01']])
      expect(findCalls('ledger_account_days', 'lt')).toEqual([['entry_date', '2025-01-17']])
      expect(findCalls('ledger_account_days', 'lte')).toEqual([])
    })

    it('reads the lines instead when the window holds more day rows than one read returns', async () => {
      // Paged, a compaction between two pages (a day's writer rows folded
      // into one) shifts the rows under the offset and the next page skips
      // some. So the day rows are read in one statement or not at all.
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: true })
      enqueue({
        data: Array.from({ length: 1000 }, (_, i) => ({ fiscal_period_id: 'fp-2026', entry_date: '2026-01-01', slot: i, debit: '1.00', credit: '0' })),
      })
      enqueue({ data: [{ id: 'entry-1' }] })
      enqueue({ data: [{ id: 'line-1', journal_entry_id: 'entry-1', debit_amount: 1001, credit_amount: 0 }] })

      expect(await sumAccountBalance(supabase as never, 'company-1', '1930', { cutoffDate: '2026-12-01' })).toBe(1001)
      expect(findCalls('ledger_account_days', 'range')).toEqual([[0, 999]])
      expect(findCalls('journal_entries', 'lte')).toEqual([['entry_date', '2026-12-01']])
      expect(findCalls('journal_entry_lines', 'eq')).toContainEqual(['account_number', '1930'])
    })

    it('returns 0 when nothing is booked on the account', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueueSummaryRead(enqueue, [])
      expect(await sumAccountBalance(supabase as never, 'company-1', '1630')).toBe(0)
    })

    it('returns null, never 0, when the day rows cannot be read', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: true })
      enqueue({ error: { message: 'statement timeout' } })
      expect(await sumAccountBalance(supabase as never, 'company-1', '1630')).toBeNull()
    })
  })

  describe('from the journal lines, while the summaries are not built', () => {
    it('sums debit - credit over posted AND reversed entries (the trial-balance predicate)', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueueLineRead(enqueue, [
        { debit_amount: 1000, credit_amount: 0 },
        { debit_amount: 0, credit_amount: 250.5 },
      ])

      const sum = await sumAccountBalance(supabase as never, 'company-1', '1630', {
        cutoffDate: '2026-08-20',
      })

      expect(sum).toBe(749.5)
      const inCalls = findCalls('journal_entries', 'in')
      expect(inCalls).toContainEqual(['status', [...LEDGER_BALANCE_STATUSES]])
      expect(LEDGER_BALANCE_STATUSES).toEqual(['posted', 'reversed'])
      // The old drift predicate was .eq('status', 'posted'): it must be gone.
      expect(findCalls('journal_entries', 'eq')).not.toContainEqual(['status', 'posted'])
      expect(findCalls('journal_entries', 'lte')).toContainEqual(['entry_date', '2026-08-20'])
      expect(findCalls('journal_entry_lines', 'eq')).toContainEqual(['account_number', '1630'])
      expect(supabase.from).not.toHaveBeenCalledWith('ledger_account_days')
    })

    it('applies beforeDate as an exclusive upper bound', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueueLineRead(enqueue, [{ debit_amount: 10, credit_amount: 0 }])

      await sumAccountBalance(supabase as never, 'company-1', '1630', { beforeDate: '2025-01-17' })

      expect(findCalls('journal_entries', 'lt')).toContainEqual(['entry_date', '2025-01-17'])
    })

    it('returns 0 when nothing is booked on the account', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueueLineRead(enqueue, [])
      expect(await sumAccountBalance(supabase as never, 'company-1', '1630')).toBe(0)
    })

    it('returns null, never 0, when the read fails', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: false })
      enqueue({ error: { message: 'statement timeout' } })
      expect(await sumAccountBalance(supabase as never, 'company-1', '1630')).toBeNull()
    })
  })

  it('throws with strict, and keeps what went wrong, so the caller can tell a timeout', async () => {
    const failing = [
      [{ data: true }, { error: { message: 'canceling statement due to statement timeout' } }],
      [{ data: false }, { error: { message: 'canceling statement due to statement timeout' } }],
      [{ error: { message: 'canceling statement due to statement timeout' } }],
    ]
    for (const answers of failing) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      for (const answer of answers) enqueue(answer)
      await expect(sumAccountBalance(supabase as never, 'company-1', '1630', { strict: true })).rejects.toThrow(
        /^Kunde inte läsa det bokförda saldot på 1630: .*canceling statement due to statement timeout/,
      )
    }
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueSummaryRead(enqueue, [])
    expect(await sumAccountBalance(supabase as never, 'company-1', '1630', { strict: true })).toBe(0)
  })

  it('returns null, never 0, when it cannot tell which read applies', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'connection reset' } })
    expect(await sumAccountBalance(supabase as never, 'company-1', '1630')).toBeNull()
    expect(supabase.from).not.toHaveBeenCalled()
  })
})

// The rule itself (a posted IB on a fiscal year's first day, a date whose IB
// entries cancel is none) is public.account_ib_floor, proved in
// tests/pg/bank-reconciliation-floor-and-window.pg.test.ts.
describe('findOpeningBalanceFloor', () => {
  beforeEach(() => vi.clearAllMocks())

  it('maps the row the database answers', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { floor_date: '2026-01-01', amount: '-2768.00', entry_ids: ['ib-2026'] } })

    const floor = await findOpeningBalanceFloor(supabase as never, 'company-1', '1630', '2026-09-27')

    expect(floor).toEqual({ date: '2026-01-01', amount: -2768, entryIds: ['ib-2026'] })
    expect(supabase.rpc).toHaveBeenCalledWith('account_ib_floor', {
      p_company_id: 'company-1',
      p_account_number: '1630',
      p_through: '2026-09-27',
    })
  })

  it('returns null when the database answers no floor', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })
    expect(await findOpeningBalanceFloor(supabase as never, 'company-1', '1630', '2026-09-27')).toBeNull()
  })

  it('throws on a read failure instead of guessing the floor', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ error: { message: 'statement timeout' } })
    await expect(findOpeningBalanceFloor(supabase as never, 'company-1', '1630', '2026-09-27')).rejects.toThrow(
      /statement timeout/,
    )
  })
})
