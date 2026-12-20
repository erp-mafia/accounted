import { describe, it, expect, vi, beforeEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { makeJournalEntry, makeJournalEntryLine } from '@/tests/helpers'
import {
  BookkeepingDatabaseError,
  CannotCorrectNonPostedError,
  K3TransitionCorrectionOwnFlowError,
  NoOpenPeriodForDateError,
  TargetPeriodClosedError,
} from '@/lib/bookkeeping/errors'

// ============================================================
// Mock: sequential results, separate client/builder (see storno-service.test)
// ============================================================

let resultIdx: number
let results: Array<{ data?: unknown; error?: unknown }>
let inserts: Array<{ table: string; payload: unknown }>

function makeBuilder(table: string) {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'update', 'delete']) {
    b[m] = vi.fn().mockReturnValue(b)
  }
  b.insert = vi.fn().mockImplementation((payload: unknown) => {
    inserts.push({ table, payload })
    return b
  })
  b.single = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  b.maybeSingle = vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null })
  b.then = (resolve: (v: unknown) => void) => resolve(results[resultIdx++] ?? { data: null, error: null })
  return b
}

function makeClient() {
  return {
    from: vi.fn().mockImplementation((table: string) => makeBuilder(table)),
    rpc: vi.fn().mockImplementation(async () => results[resultIdx++] ?? { data: null, error: null }),
  }
}

vi.mock('@/lib/bookkeeping/engine', () => ({
  validateBalance: vi.fn().mockReturnValue({ valid: true, totalDebit: 1008.75, totalCredit: 1008.75 }),
  // Posting through commit_journal_entry: consumes the queued result in the
  // slot the client-side "update to posted" used to take.
  commitStornoOrCorrectionDraft: vi.fn(),
}))

// On-demand BAS backfill: never triggered here (accounts resolve on the
// first read in every scenario below).
vi.mock('@/lib/bookkeeping/account-backfill', () => ({
  backfillStandardBASAccounts: vi.fn(async () => []),
}))

// resolvePeriodStatusForDate is the classification gate: mock it directly so
// each test controls whether the target date is open/locked/closed/uncovered.
const mockResolve = vi.fn()
vi.mock('@/lib/core/bookkeeping/period-service', () => ({
  resolvePeriodStatusForDate: (...args: unknown[]) => mockResolve(...args),
}))

// The storno target check has its own tests (storno-target.test.ts).
vi.mock('@/lib/core/bookkeeping/storno-target', () => ({
  assertStornoTarget: vi.fn(async (_s: unknown, _c: string, original: { entry_date: string; fiscal_period_id: string }, date?: string) => ({
    date: date ?? original.entry_date,
    fiscal_period_id: original.fiscal_period_id,
    moved: false,
  })),
}))

import { recordateEntry } from '../storno-service'
import { validateBalance, commitStornoOrCorrectionDraft } from '@/lib/bookkeeping/engine'

const original = makeJournalEntry({
  id: 'orig-1',
  status: 'posted',
  description: 'One.com',
  entry_date: '2026-07-03',
  fiscal_period_id: 'fp-2026',
  voucher_series: 'A',
  lines: [
    makeJournalEntryLine({ account_number: '6230', debit_amount: 1008.75, credit_amount: 0 }),
    makeJournalEntryLine({ account_number: '1930', debit_amount: 0, credit_amount: 1008.75 }),
  ],
})

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  resultIdx = 0
  results = []
  inserts = []
  vi.mocked(validateBalance).mockReturnValue({ valid: true, totalDebit: 1008.75, totalCredit: 1008.75 })
  vi.mocked(commitStornoOrCorrectionDraft).mockImplementation(async () => {
    const result = results[resultIdx++] ?? { data: null, error: null }
    return { error: (result.error as { message: string } | null | undefined) ?? null }
  })
})

describe('recordateEntry', () => {
  it('throws no_date_change when the new date equals the current date', async () => {
    results = [{ data: original, error: null }]
    const supabase = makeClient()
    await expect(
      recordateEntry(supabase as never, 'company-1', 'user-1', 'orig-1', '2026-07-03')
    ).rejects.toMatchObject({ code: 'MEANINGLESS_CORRECTION', reason: 'no_date_change' })
    // Classification is never reached for a no-op move.
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it('answers a failed read of the original as a database error, not "no such verifikat", and writes nothing', async () => {
    results = [{ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }]
    const supabase = makeClient()
    await expect(
      recordateEntry(supabase as never, 'company-1', 'user-1', 'orig-1', '2025-07-03')
    ).rejects.toBeInstanceOf(BookkeepingDatabaseError)
    expect(inserts).toEqual([])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('rejects a non-posted entry', async () => {
    results = [{ data: { ...original, status: 'draft' }, error: null }]
    const supabase = makeClient()
    await expect(
      recordateEntry(supabase as never, 'company-1', 'user-1', 'orig-1', '2025-07-03')
    ).rejects.toBeInstanceOf(CannotCorrectNonPostedError)
  })

  it('refuses to move into a closed fiscal year', async () => {
    results = [{ data: original, error: null }]
    mockResolve.mockResolvedValue({ status: 'closed', period_id: 'fp-2025', lock_date: null })
    const supabase = makeClient()
    await expect(
      recordateEntry(supabase as never, 'company-1', 'user-1', 'orig-1', '2025-07-03')
    ).rejects.toBeInstanceOf(TargetPeriodClosedError)
  })

  it('refuses to move into a locked period and carries the lock date', async () => {
    results = [{ data: original, error: null }]
    mockResolve.mockResolvedValue({ status: 'locked', period_id: 'fp-2025', lock_date: '2025-12-31' })
    const supabase = makeClient()
    await expect(
      recordateEntry(supabase as never, 'company-1', 'user-1', 'orig-1', '2025-07-03')
    ).rejects.toMatchObject({ code: 'TARGET_PERIOD_LOCKED', lockDate: '2025-12-31' })
  })

  it('refuses when no fiscal period covers the date', async () => {
    results = [{ data: original, error: null }]
    mockResolve.mockResolvedValue({ status: 'open', period_id: null, lock_date: null })
    const supabase = makeClient()
    await expect(
      recordateEntry(supabase as never, 'company-1', 'user-1', 'orig-1', '2025-07-03')
    ).rejects.toBeInstanceOf(NoOpenPeriodForDateError)
  })

  // The verifikat a booked K3 transition was posted with: a move is a storno
  // and a copy on the new date, so the storno would open the transition
  // again and the copy book its adjustment beside it once it is booked again
  // (own-correction-flow.ts). A redate is never moved: refused with the
  // transition read and nothing written.
  it("refuses to move the K3 transition's verifikat, before anything is written", async () => {
    mockResolve.mockResolvedValue({ status: 'open', period_id: 'fp-2026', lock_date: null })
    results = [
      // 0: recordate fetch original
      {
        data: { ...original, source_type: 'system', entry_date: '2026-01-01', description: 'Övergång till K3 (BFNAR 2012:1 kap. 35)' },
        error: null,
      },
      // 1: the transition names it (k3TransitionRecordsVoucher)
      { data: { id: 'k3t-1' }, error: null },
    ]
    const supabase = makeClient()

    const err = await recordateEntry(supabase as never, 'company-1', 'user-1', 'orig-1', '2026-06-30').catch((e) => e)

    expect(err).toBeInstanceOf(K3TransitionCorrectionOwnFlowError)
    expect(err).toMatchObject({ code: 'K3_TRANSITION_CORRECTION_OWN_FLOW', journalEntryId: 'orig-1' })
    expect(vi.mocked(supabase.from).mock.calls.map(([table]) => table)).toEqual(['journal_entries', 'k3_transitions'])
    expect(inserts).toEqual([])
    expect(commitStornoOrCorrectionDraft).not.toHaveBeenCalled()
  })

  it('moves the entry: storno in the original period, corrected in the target period with the new date', async () => {
    mockResolve.mockResolvedValue({ status: 'open', period_id: 'fp-2025', lock_date: null })
    const reversalEntry = makeJournalEntry({ id: 'reversal-1', reverses_id: 'orig-1' })
    const correctedEntry = makeJournalEntry({ id: 'corrected-1', correction_of_id: 'orig-1' })
    // recordateEntry fetches the original once and hands it to correctEntry via
    // preloadedOriginal, so there is no second original fetch in the sequence.
    results = [
      { data: original, error: null },                                                              // 0 recordate fetch original
      { data: { name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' }, error: null }, // 1 target period
      { data: [{ id: 'a1', account_number: '6230' }, { id: 'a2', account_number: '1930' }], error: null }, // 2 accounts (Step 0)
      { data: reversalEntry, error: null },                                                         // 3 insert reversal
      { data: null, error: null },                                                                  // 4 reversal lines
      { data: null, error: null },                                                                  // 5 post reversal
      { data: correctedEntry, error: null },                                                        // 6 insert corrected
      { data: null, error: null },                                                                  // 7 corrected lines
      { data: null, error: null },                                                                  // 8 post corrected
      { data: [{ id: 'orig-1' }], error: null },                                                    // 9 CAS
      { data: null, error: null },                                                                  // 10 relink transactions
      { data: null, error: null },                                                                  // 10b relink voucher links (#2364)
      { data: null, error: null },                                                                  // 10b' relink customer payment rows
      { data: null, error: null },                                                                  // 10b'' relink supplier payment rows
      { data: null, error: null },                                                                  // 10b''' relink supplier invoice payment pointer
      { data: null, error: null },                                                                  // 10c relink invoice pointer
      { data: null, error: null },                                                                  // 10d relink supplier invoice pointer
      { data: null, error: null },                                                                  // 10e relink inbox item pointer
      { data: null, error: null },                                                                  // 10f relink utlägg pointer
      { data: null, error: null },                                                                  // 11 relink documents
      { data: { ...reversalEntry, lines: [] }, error: null },                                       // 12 final reversal
      { data: { ...correctedEntry, lines: [] }, error: null },                                      // 13 final corrected
    ]
    const supabase = makeClient()
    const result = await recordateEntry(supabase as never, 'company-1', 'user-1', 'orig-1', '2025-07-03')
    expect(result.corrected.id).toBe('corrected-1')

    const je = inserts
      .filter((i) => i.table === 'journal_entries')
      .map((i) => i.payload as { source_type: string; fiscal_period_id: string; entry_date: string })
    expect(je[0]).toMatchObject({ source_type: 'storno', fiscal_period_id: 'fp-2026', entry_date: '2026-07-03' })
    expect(je[1]).toMatchObject({ source_type: 'correction', fiscal_period_id: 'fp-2025', entry_date: '2025-07-03' })
    expect(mockResolve).toHaveBeenCalledWith(expect.anything(), 'company-1', '2025-07-03')
  })

  it('the moved entry keeps every dimension of the original lines, custom dimensions included', async () => {
    mockResolve.mockResolvedValue({ status: 'open', period_id: 'fp-2025', lock_date: null })
    const bag = { '1': 'KS01', '6': 'P001', '20': 'KUND42' }
    const tagged = {
      ...original,
      lines: [
        makeJournalEntryLine({ account_number: '6230', debit_amount: 1008.75, credit_amount: 0, dimensions: bag, cost_center: 'KS01', project: 'P001', sort_order: 0 }),
        makeJournalEntryLine({ account_number: '1930', debit_amount: 0, credit_amount: 1008.75, sort_order: 1 }),
      ],
    }
    const reversalEntry = makeJournalEntry({ id: 'reversal-1', reverses_id: 'orig-1' })
    const correctedEntry = makeJournalEntry({ id: 'corrected-1', correction_of_id: 'orig-1' })
    results = [
      { data: tagged, error: null },
      { data: { name: '2025', period_start: '2025-01-01', period_end: '2025-12-31' }, error: null },
      { data: [{ id: 'a1', account_number: '6230' }, { id: 'a2', account_number: '1930' }], error: null },
      { data: reversalEntry, error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: correctedEntry, error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: [{ id: 'orig-1' }], error: null },
      { data: null, error: null },
      { data: null, error: null },
      { data: null, error: null }, // relink customer payment rows
      { data: null, error: null }, // relink supplier payment rows
      { data: null, error: null }, // relink supplier invoice payment pointer
      { data: null, error: null }, // relink invoice pointer
      { data: null, error: null }, // relink supplier invoice pointer
      { data: null, error: null }, // relink inbox item pointer
      { data: null, error: null }, // relink utlägg pointer
      { data: null, error: null },
      { data: { ...reversalEntry, lines: [] }, error: null },
      { data: { ...correctedEntry, lines: [] }, error: null },
    ]

    await recordateEntry(makeClient() as never, 'company-1', 'user-1', 'orig-1', '2025-07-03')

    const lineInserts = inserts
      .filter((i) => i.table === 'journal_entry_lines')
      .map((i) => i.payload as Array<{ account_number: string; dimensions: Record<string, string> }>)
    // [0] is the storno, [1] the entry in its new period: both carry the bag.
    for (const batch of lineInserts) {
      expect(batch.find((l) => l.account_number === '6230')?.dimensions).toEqual(bag)
      expect(batch.find((l) => l.account_number === '1930')?.dimensions).toEqual({})
    }
    expect(lineInserts).toHaveLength(2)
  })
})
