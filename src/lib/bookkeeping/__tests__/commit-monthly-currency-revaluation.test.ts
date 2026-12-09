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

const { commitMonthlyCurrencyRevaluation } = await import('../engine')
const { BookkeepingDatabaseError, MonthlyCurrencyRevaluationExistsError } = await import('../errors')

const NUMBERS: Record<string, number> = { 'reval-draft': 7, 'reversal-draft': 8 }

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
    })
    expect(entry).toMatchObject({ id: 'reval-draft', voucher_number: 7 })
    expect(reversal).toMatchObject({ id: 'reversal-draft', voucher_number: 8 })
    expect(updates()).toEqual([])
    expect(emit.mock.calls.filter(([event]) => event.type === 'journal_entry.committed')).toHaveLength(2)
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
