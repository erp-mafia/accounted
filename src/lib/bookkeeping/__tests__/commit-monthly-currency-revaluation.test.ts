/**
 * commitMonthlyCurrencyRevaluation: the engine door to
 * commit_monthly_currency_revaluation, which posts a month end's currency
 * revaluation and its återföring of the next day in one transaction. A
 * refusal (the month end is booked already, a lock) leaves both drafts
 * cancelled and posts nothing; the two posted verifikat are announced with
 * journal_entry.committed like every other.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

const emit = vi.fn().mockResolvedValue(undefined)
vi.mock('@/lib/events', () => ({
  eventBus: { emit: (...args: unknown[]) => emit(...args) },
}))

const { commitEntry, commitMonthlyCurrencyRevaluation } = await import('../engine')
const { BookkeepingDatabaseError, MonthlyCurrencyRevaluationExistsError, MonthlyRevaluationPostedInPairError } = await import('../errors')
const { errorResponse } = await import('@/lib/errors/get-structured-error')
const { getErrorMessage } = await import('@/lib/errors/get-error-message')

const NUMBERS: Record<string, number> = { 'repair-draft': 6, 'reval-draft': 7, 'reversal-draft': 8, 'june-reversal': 2 }

function makeSupabase(rpcError: { code?: string; message: string } | null) {
  const mock = createTableMockSupabase({
    'rpc:commit_monthly_currency_revaluation': {
      data: rpcError ? null : [{ revaluation_voucher_number: 7, reversal_voucher_number: 8 }],
      error: rpcError,
    },
    // The reload of each posted verifikat, by the id it asks for.
    journal_entries: (calls) => {
      const id = calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1] as string
      return {
        data: {
          id,
          company_id: 'co',
          status: 'posted',
          voucher_series: 'A',
          voucher_number: NUMBERS[id],
          lines: [
            { account_number: '1510', debit_amount: 500, credit_amount: 0 },
            { account_number: '3960', debit_amount: 0, credit_amount: 500 },
          ],
        },
      }
    },
  })
  return {
    supabase: mock.supabase as never,
    rpc: mock.supabase.rpc,
    updates: () => mock.payloads('journal_entries', 'update'),
    cancelled: () => mock.findCalls('journal_entries', 'eq').filter(([column]) => column === 'id').map(([, id]) => id),
  }
}

const drafts = { revaluation: { id: 'reval-draft' }, reversal: { id: 'reversal-draft' } }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('commitMonthlyCurrencyRevaluation', () => {
  it('commits both drafts in one RPC and announces both verifikat', async () => {
    const { supabase, rpc, updates } = makeSupabase(null)

    const { entry, reversal } = await commitMonthlyCurrencyRevaluation(supabase, 'co', 'user-1', drafts)

    expect(rpc).toHaveBeenCalledOnce()
    expect(rpc).toHaveBeenCalledWith('commit_monthly_currency_revaluation', {
      p_company_id: 'co',
      p_revaluation_entry_id: 'reval-draft',
      p_reversal_entry_id: 'reversal-draft',
      p_commit_method: null,
      p_actor_type: null,
      p_actor_label: null,
      p_repair_storno_ids: [],
    })
    expect(entry).toMatchObject({ id: 'reval-draft', voucher_number: 7 })
    expect(reversal).toMatchObject({ id: 'reversal-draft', voucher_number: 8 })
    expect(updates()).toEqual([])
    expect(emit.mock.calls.filter(([event]) => event.type === 'journal_entry.committed')).toHaveLength(2)
  })

  it('posts the storno of the half left alone in the same RPC, and announces it as a storno', async () => {
    const { supabase, rpc } = makeSupabase(null)

    await commitMonthlyCurrencyRevaluation(supabase, 'co', 'user-1', {
      ...drafts,
      repairs: [{ id: 'repair-draft', reverses_id: 'june-reversal' }],
    })

    expect(rpc).toHaveBeenCalledOnce()
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_repair_storno_ids: ['repair-draft'] })
    const committed = emit.mock.calls.filter(([event]) => event.type === 'journal_entry.committed')
    expect(committed.map(([event]) => event.payload.entry.id)).toEqual(['repair-draft', 'reval-draft', 'reversal-draft'])
    const reversed = emit.mock.calls.filter(([event]) => event.type === 'journal_entry.reversed')
    expect(reversed).toHaveLength(1)
    expect(reversed[0][0].payload).toMatchObject({
      originalEntry: { id: 'june-reversal' },
      reversalEntry: { id: 'repair-draft' },
      companyId: 'co',
    })
  })

  it('answers a pair changed under it with every draft cancelled, the storno too', async () => {
    const { supabase, cancelled } = makeSupabase({ code: 'PT409', message: 'FX_MONTHLY_REVALUATION_PAIR_CHANGED' })

    await expect(
      commitMonthlyCurrencyRevaluation(supabase, 'co', 'user-1', {
        ...drafts,
        repairs: [{ id: 'repair-draft', reverses_id: 'june-reversal' }],
      }),
    ).rejects.toMatchObject({ name: 'BookkeepingDatabaseError', pgCode: 'PT409', cause: 'FX_MONTHLY_REVALUATION_PAIR_CHANGED' })
    expect(cancelled()).toEqual(['reval-draft', 'reversal-draft', 'repair-draft'])
    expect(emit).not.toHaveBeenCalled()
  })

  it('answers a month end booked already as MonthlyCurrencyRevaluationExistsError, with both drafts cancelled', async () => {
    const { supabase, updates, cancelled } = makeSupabase({ code: 'PT409', message: 'FX_MONTHLY_REVALUATION_EXISTS' })

    await expect(commitMonthlyCurrencyRevaluation(supabase, 'co', 'user-1', drafts)).rejects.toBeInstanceOf(
      MonthlyCurrencyRevaluationExistsError,
    )

    expect(updates()).toEqual([{ status: 'cancelled' }, { status: 'cancelled' }])
    expect(cancelled()).toEqual(['reval-draft', 'reversal-draft'])
    expect(emit).not.toHaveBeenCalled()
  })

  it('answers a lock as PERIOD_LOCKED, with both drafts cancelled', async () => {
    const { supabase, updates } = makeSupabase({ code: '23514', message: 'Bookkeeping is locked through 2026-06-30' })

    const error = await commitMonthlyCurrencyRevaluation(supabase, 'co', 'user-1', drafts).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(BookkeepingDatabaseError)
    expect(error).toMatchObject({ code: 'PERIOD_LOCKED', operation: 'commit_monthly_currency_revaluation' })
    expect(updates()).toEqual([{ status: 'cancelled' }, { status: 'cancelled' }])
    expect(emit).not.toHaveBeenCalled()
  })
})

describe('the generic commit refuses a draft of a month end\'s pair', () => {
  const YEAR = { period_start: '2026-01-01', period_end: '2026-12-31' }
  const POSTED = { id: 'draft-1', status: 'posted', voucher_series: 'A', voucher_number: 9, lines: [] }

  function draftOf(draft: { source_id: string | null; entry_date: string }) {
    return createTableMockSupabase({
      journal_entries: [
        { data: { source_type: 'currency_revaluation' } },
        { data: { ...draft, fiscal_period_id: 'fy-2026' } },
        { data: POSTED },
      ],
      fiscal_periods: { data: YEAR },
      'rpc:commit_journal_entry': { data: [{ voucher_number: 9 }] },
    })
  }

  it.each([
    ['the revaluation', { source_id: null, entry_date: '2026-06-30' }],
    ['its återföring', { source_id: 'reval-draft', entry_date: '2026-07-01' }],
  ])('%s: refused before a number is drawn', async (_half, draft) => {
    const mock = draftOf(draft)

    const failure = await commitEntry(mock.supabase as never, 'co', 'user-1', 'draft-1').catch((err: unknown) => err)

    expect(failure).toBeInstanceOf(MonthlyRevaluationPostedInPairError)
    expect(failure).toMatchObject({ code: 'FX_MONTHLY_REVALUATION_POSTED_IN_PAIR', journalEntryId: 'draft-1' })
    expect(mock.supabase.rpc).not.toHaveBeenCalled()
    expect(mock.findCalls('journal_entries', 'update')).toEqual([])
    // Only a draft is read for its shape: a posted verifikat is the RPC's to answer.
    expect(mock.findCalls('journal_entries', 'eq')).toContainEqual(['status', 'draft'])
    expect(emit).not.toHaveBeenCalled()
  })

  it.each([
    // The year-end close's own pair: the balansdag, and the next year's first day.
    ['the balansdag revaluation', { source_id: null, entry_date: '2026-12-31' }],
    ['the återföring of last year\'s', { source_id: 'reval-2025', entry_date: '2026-01-01' }],
    ['a revaluation on a day that is no month end', { source_id: null, entry_date: '2026-06-15' }],
  ])('%s: committed as before', async (_what, draft) => {
    const mock = draftOf(draft)

    expect(await commitEntry(mock.supabase as never, 'co', 'user-1', 'draft-1')).toEqual(POSTED)
    expect(mock.findCall('rpc:commit_journal_entry', 'rpc')).toEqual([expect.objectContaining({ p_entry_id: 'draft-1' })])
  })

  it('answers 409 with the draft named, telling to delete it and run the month end again', async () => {
    const response = errorResponse(new MonthlyRevaluationPostedInPairError('draft-1'), { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as never)
    const body = (await response.json()) as { error: { code: string; message: string; details?: unknown } }

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('FX_MONTHLY_REVALUATION_POSTED_IN_PAIR')
    expect(body.error.message).toMatch(/radera det och omvärdera per månadsskiftet igen/)
    expect(body.error.details).toEqual({ journal_entry_id: 'draft-1' })
    expect(getErrorMessage(new MonthlyRevaluationPostedInPairError('draft-1'))).toBe(body.error.message)
  })
})
