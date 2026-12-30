/**
 * The storno under the company's busy lock (cash-account-busy.ts).
 *
 * commit_journal_entry holds the company row until it commits, and two
 * statements of a storno observe that row with FOR SHARE NOWAIT: its lines
 * insert (lock_cash_history_for_journal_line) and the compare-and-set that
 * marks the original reversed (guard_bank_booking_context, on a posted
 * verifikat's status change). Both are refused at once with
 * CASH_ACCOUNT_OPERATION_BUSY while another booking of the same company is
 * being numbered. "Ångra alla" on the transactions page undoes five rows at
 * a time, so the undos refused each other: one storno was cancelled as a
 * draft, another only after it had drawn its voucher number, and that one
 * was answered "already reversed" while its original stood untouched.
 *
 * A refused statement changes nothing (tests/pg/storno-busy-lock-leaves-
 * nothing.pg.test.ts), so the engine tries the same statement again on the
 * shared bounded waits, as it already did for a draft's lines.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/events', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue([]) },
}))

vi.mock('@/lib/bookkeeping/account-backfill', () => ({
  backfillStandardBASAccounts: vi.fn().mockResolvedValue([]),
}))

// Where the storno lands has its own tests (storno-target.test.ts): the
// original's date in its own open year here.
vi.mock('@/lib/core/bookkeeping/storno-target', () => ({
  assertStornoTarget: vi.fn(async (_s: unknown, _c: string, original: { entry_date: string; fiscal_period_id: string }) => ({
    date: original.entry_date,
    fiscal_period_id: original.fiscal_period_id,
    moved: false,
  })),
}))

import { cancelOrphanedEntry, reverseEntry } from '../engine'
import { CASH_ACCOUNT_BUSY_RETRY, isCashAccountBusy } from '../cash-account-busy'
import { BookkeepingDatabaseError, EntryAlreadyReversedError, bookkeepingErrorResponse } from '../errors'
import { getErrorEntry } from '@/lib/errors/structured-errors'

const BUSY = { code: 'PT409', message: 'CASH_ACCOUNT_OPERATION_BUSY', details: null, hint: null }
const OK = { data: null, error: null }

/** A bank row's verifikat, as "Ångra alla" stornoes it. */
const ORIGINAL = {
  id: 'entry-1',
  company_id: 'company-1',
  status: 'posted',
  fiscal_period_id: 'period-1',
  voucher_series: 'A',
  voucher_number: 25,
  entry_date: '2026-05-27',
  description: 'Bank row',
  source_type: 'bank_transaction',
  source_id: 'tx-1',
  lines: [
    { account_number: '6540', debit_amount: 400, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: 400 },
  ],
}
const STORNO = { id: 'storno-1', reverses_id: 'entry-1', source_type: 'storno', status: 'draft', entry_date: '2026-05-27' }

type Outcome = { data?: unknown; error: unknown }

/**
 * A client whose line inserts, compare-and-sets and cleanup RPCs answer from
 * the given scripts, in order (then success); every other read answers what
 * a storno of ORIGINAL reads.
 */
function buildSupabase(script: { lineInserts?: Outcome[]; compareAndSets?: Outcome[]; cancels?: Outcome[] } = {}) {
  const lineInserts: unknown[] = []
  const compareAndSets: unknown[] = []
  const draftCancels: unknown[] = []
  const singles = [
    { data: ORIGINAL, error: null }, // the original with its lines
    { data: STORNO, error: null }, // the storno's draft header
    { data: { ...STORNO, status: 'posted', voucher_number: 28, lines: [] }, error: null }, // the posted storno
  ]
  let single = 0
  const next = (queue: Outcome[] | undefined, fallback: Outcome) => (queue && queue.length > 0 ? queue.shift()! : fallback)

  const from = vi.fn((table: string) => {
    let update: Record<string, unknown> | null = null
    const chain: Record<string, unknown> = {}
    for (const method of ['select', 'eq', 'in', 'is', 'gt', 'order', 'limit', 'delete', 'insert']) {
      chain[method] = () => chain
    }
    chain.update = (payload: Record<string, unknown>) => {
      update = payload
      return chain
    }
    chain.single = async () => singles[single++] ?? OK
    chain.maybeSingle = chain.single
    chain.then = (resolve: (value: unknown) => void) => {
      if (table === 'journal_entries' && update?.status === 'reversed') {
        compareAndSets.push(update)
        return resolve(next(script.compareAndSets, { data: [{ id: ORIGINAL.id }], error: null }))
      }
      if (table === 'journal_entries' && update?.status === 'cancelled') {
        draftCancels.push(update)
        return resolve(OK)
      }
      if (table === 'chart_of_accounts') {
        return resolve({
          data: [
            { id: 'acc-6540', account_number: '6540' },
            { id: 'acc-1930', account_number: '1930' },
          ],
          error: null,
        })
      }
      return resolve({ data: [], error: null })
    }
    if (table === 'journal_entry_lines') {
      chain.insert = (rows: unknown) => {
        lineInserts.push(rows)
        return Promise.resolve(next(script.lineInserts, OK))
      }
    }
    return chain
  })

  const rpc = vi.fn(async (name: string) => {
    if (name === 'cancel_orphaned_entry') return next(script.cancels, { data: { cancelled: true }, error: null })
    if (name === 'commit_journal_entry') return { data: [{ voucher_number: 28 }], error: null }
    return { data: { released: 1, dropped: 0 }, error: null }
  })

  const rpcCalls = (name: string) => rpc.mock.calls.filter(([called]) => called === name)
  return { supabase: { from, rpc }, lineInserts, compareAndSets, draftCancels, rpcCalls }
}

const undo = (supabase: unknown) => reverseEntry(supabase as never, 'company-1', 'user-1', 'entry-1')

const realDelays = CASH_ACCOUNT_BUSY_RETRY.delaysMs

beforeEach(() => {
  vi.clearAllMocks()
  CASH_ACCOUNT_BUSY_RETRY.delaysMs = [0, 0, 0, 0]
})
afterEach(() => {
  CASH_ACCOUNT_BUSY_RETRY.delaysMs = realDelays
})

describe('reverseEntry: the storno under the busy company lock', () => {
  it('writes the lines again when another booking held the company, and posts the storno', async () => {
    const { supabase, lineInserts, draftCancels, rpcCalls } = buildSupabase({
      lineInserts: [{ error: BUSY }, { error: BUSY }],
    })

    const storno = await undo(supabase)

    expect(storno.id).toBe('storno-1')
    expect(lineInserts).toHaveLength(3)
    expect(lineInserts[1]).toEqual(lineInserts[0])
    expect(lineInserts[2]).toEqual(lineInserts[0])
    // Never cancelled on the way, and numbered once.
    expect(draftCancels).toEqual([])
    expect(rpcCalls('commit_journal_entry')).toHaveLength(1)
    expect(rpcCalls('cancel_orphaned_entry')).toEqual([])
  })

  it('marks the original reversed once the company is free, keeping the numbered storno', async () => {
    const { supabase, compareAndSets, rpcCalls } = buildSupabase({
      compareAndSets: [{ data: null, error: BUSY }, { data: null, error: BUSY }],
    })

    const storno = await undo(supabase)

    expect(storno.id).toBe('storno-1')
    expect(compareAndSets).toEqual([
      { status: 'reversed', reversed_by_id: 'storno-1' },
      { status: 'reversed', reversed_by_id: 'storno-1' },
      { status: 'reversed', reversed_by_id: 'storno-1' },
    ])
    // The storno keeps its voucher number as a live verifikat, and the bank
    // row goes back to Att bokföra.
    expect(rpcCalls('cancel_orphaned_entry')).toEqual([])
    expect(rpcCalls('release_reversed_entry_transactions')).toHaveLength(1)
  })

  it('answers the busy refusal, not "already reversed", when the waits run out', async () => {
    const { supabase, compareAndSets, rpcCalls } = buildSupabase({
      compareAndSets: Array.from({ length: 10 }, () => ({ data: null, error: BUSY })),
    })

    const failure = await undo(supabase).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(BookkeepingDatabaseError)
    expect(failure).not.toBeInstanceOf(EntryAlreadyReversedError)
    expect(isCashAccountBusy(failure)).toBe(true)
    expect((failure as BookkeepingDatabaseError).code).toBe('CASH_ACCOUNT_OPERATION_BUSY')
    // The first try plus one per configured wait, no more.
    expect(compareAndSets).toHaveLength(1 + CASH_ACCOUNT_BUSY_RETRY.delaysMs.length)
    // Nothing reversed the original: the storno is cancelled and the row stays booked.
    expect(rpcCalls('cancel_orphaned_entry')).toHaveLength(1)
    expect(rpcCalls('release_reversed_entry_transactions')).toEqual([])
  })

  it('does not invite a retry when the storno could not be cancelled either: it stands for the original', async () => {
    const { supabase, rpcCalls } = buildSupabase({
      compareAndSets: Array.from({ length: 10 }, () => ({ data: null, error: BUSY })),
      cancels: Array.from({ length: 10 }, () => ({ data: null, error: BUSY })),
    })

    // A retry would be refused by the posted storno (a standing storno of the
    // original), so the answer stays the one this case always had.
    await expect(undo(supabase)).rejects.toBeInstanceOf(EntryAlreadyReversedError)

    expect(rpcCalls('cancel_orphaned_entry')).toHaveLength(1 + CASH_ACCOUNT_BUSY_RETRY.delaysMs.length)
  })

  it('still answers "already reversed", without trying again, when another storno got there first', async () => {
    const { supabase, compareAndSets, rpcCalls } = buildSupabase({
      compareAndSets: [{ data: [], error: null }],
    })

    await expect(undo(supabase)).rejects.toBeInstanceOf(EntryAlreadyReversedError)

    expect(compareAndSets).toHaveLength(1)
    expect(rpcCalls('cancel_orphaned_entry')).toHaveLength(1)
  })

  it('does not try the compare-and-set again for any other refusal', async () => {
    const { supabase, compareAndSets, rpcCalls } = buildSupabase({
      compareAndSets: [{ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }],
    })

    const failure = await undo(supabase).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    expect(isCashAccountBusy(failure)).toBe(false)
    expect(compareAndSets).toHaveLength(1)
    expect(rpcCalls('cancel_orphaned_entry')).toHaveLength(1)
  })
})

// Any error Postgres raises rolls the compare-and-set back, as the busy
// refusal does: the original stays posted, so "already reversed" told the
// person it was undone and let callers count it as done.
describe('reverseEntry: a compare-and-set the database refused for another reason', () => {
  const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout', details: null, hint: null }

  it('answers a retryable failure, not "already reversed", once its storno is cancelled again', async () => {
    const { supabase, compareAndSets, rpcCalls } = buildSupabase({ compareAndSets: [{ data: null, error: TIMEOUT }] })

    const failure = await undo(supabase).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(BookkeepingDatabaseError)
    expect(failure).not.toBeInstanceOf(EntryAlreadyReversedError)
    expect(failure).toMatchObject({ code: 'BOOKKEEPING_DATABASE_ERROR', operation: 'mark_original_reversed', pgCode: '57014' })
    expect(getErrorEntry('BOOKKEEPING_DATABASE_ERROR')?.retryable).toBe(true)
    expect(bookkeepingErrorResponse(failure)?.status).toBe(500)
    // Sent once: only the busy lock is waited out.
    expect(compareAndSets).toHaveLength(1)
    // The original stands: the storno is cancelled and the bank row stays booked.
    expect(rpcCalls('cancel_orphaned_entry')).toHaveLength(1)
    expect(rpcCalls('release_reversed_entry_transactions')).toEqual([])
  })

  it('keeps "already reversed" when the storno could not be cancelled: it stands for the original', async () => {
    const { supabase } = buildSupabase({
      compareAndSets: [{ data: null, error: TIMEOUT }],
      cancels: [{ data: null, error: { code: '55000', message: 'cancel_orphaned_entry: the fiscal period of journal entry is closed or locked' } }],
    })

    await expect(undo(supabase)).rejects.toBeInstanceOf(EntryAlreadyReversedError)
  })

  it.each([
    ['a request that never got an answer', { code: '', message: 'TypeError: fetch failed' }],
    ["a gateway's page", { message: 'Supabase answered HTTP 504 without JSON: 504 Gateway Time-out' }],
  ])('answers a retryable failure for %s: a storno that could be cancelled proves that nothing was reversed', async (_failure, error) => {
    const { supabase, rpcCalls } = buildSupabase({ compareAndSets: [{ data: null, error }] })

    const failure = await undo(supabase).catch((err: unknown) => err)

    expect(failure).toMatchObject({ code: 'BOOKKEEPING_DATABASE_ERROR', operation: 'mark_original_reversed' })
    expect(rpcCalls('cancel_orphaned_entry')).toHaveLength(1)
    expect(rpcCalls('release_reversed_entry_transactions')).toEqual([])
  })

  it('keeps "already reversed" when nobody answered and the storno is refused its cancel: the original points at it', async () => {
    const { supabase } = buildSupabase({
      compareAndSets: [{ data: null, error: { code: '', message: 'TypeError: fetch failed' } }],
      cancels: [{ data: null, error: { code: '55000', message: 'cancel_orphaned_entry: journal entry storno-1 is referenced by another verifikat; use a storno instead' } }],
    })

    await expect(undo(supabase)).rejects.toBeInstanceOf(EntryAlreadyReversedError)
  })
})

describe('cancelOrphanedEntry under the busy company lock', () => {
  const cancel = (supabase: unknown) => cancelOrphanedEntry(supabase as never, 'company-1', 'user-1', 'storno-1')

  it('cancels the orphan once the company is free, so it does not stay posted', async () => {
    const { supabase, rpcCalls } = buildSupabase({ cancels: [{ data: null, error: BUSY }] })

    await expect(cancel(supabase)).resolves.toEqual({ error: null })

    expect(rpcCalls('cancel_orphaned_entry')).toHaveLength(2)
  })

  it('returns the refusal when the waits run out', async () => {
    const { supabase, rpcCalls } = buildSupabase({
      cancels: Array.from({ length: 10 }, () => ({ data: null, error: BUSY })),
    })

    const { error } = await cancel(supabase)

    expect(isCashAccountBusy(error)).toBe(true)
    expect(rpcCalls('cancel_orphaned_entry')).toHaveLength(1 + CASH_ACCOUNT_BUSY_RETRY.delaysMs.length)
  })

  it('does not try again when the door refuses for any other reason', async () => {
    const refusal = { code: '55000', message: 'cancel_orphaned_entry: journal entry is referenced by another verifikat' }
    const { supabase, rpcCalls } = buildSupabase({ cancels: [{ data: null, error: refusal }] })

    await expect(cancel(supabase)).resolves.toEqual({ error: refusal })

    expect(rpcCalls('cancel_orphaned_entry')).toHaveLength(1)
  })
})
