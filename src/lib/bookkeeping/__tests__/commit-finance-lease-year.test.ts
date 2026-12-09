/**
 * commitFinanceLeaseYear: the engine door to commit_finance_lease_year, which
 * records a year of finansiella leasingavtal and numbers its verifikat (each
 * new lease's start, then the year-end adjustment) in one transaction. A
 * refusal (the year booked already, not a K3 year, no capitalisation choice,
 * a register that changed) leaves every draft cancelled and posts nothing; a
 * posted verifikat is announced with journal_entry.committed like every
 * other.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

const emit = vi.fn().mockResolvedValue(undefined)
vi.mock('@/lib/events', () => ({
  eventBus: { emit: (...args: unknown[]) => emit(...args) },
}))

const { commitFinanceLeaseYear } = await import('../engine')
const { BookkeepingDatabaseError, FinanceLeaseRefusedError } = await import('../errors')

const posted = (id: string, voucherNumber: number) => ({
  data: { id, company_id: 'co', status: 'posted', voucher_series: 'A', voucher_number: voucherNumber, lines: [] },
})

function makeSupabase(rpcError: { code?: string; message: string } | null) {
  const mock = createTableMockSupabase({
    'rpc:commit_finance_lease_year': {
      data: rpcError ? null : [{ entry_id: 'start-1', voucher_number: 7 }, { entry_id: 'year-end-1', voucher_number: 8 }],
      error: rpcError,
    },
    journal_entries: [posted('start-1', 7), posted('year-end-1', 8)],
  })
  return {
    supabase: mock.supabase as never,
    rpc: mock.supabase.rpc,
    updates: () => mock.payloads('journal_entries', 'update'),
  }
}

const INPUT = {
  fiscalPeriodId: 'fp-2026',
  starts: [{ leaseId: 'lease-1', draft: { id: 'start-1' } }],
  yearEnd: { id: 'year-end-1' },
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('commitFinanceLeaseYear', () => {
  it('records the year and numbers the starts and the year-end in one RPC, and announces each verifikat', async () => {
    const { supabase, rpc, updates } = makeSupabase(null)
    const result = await commitFinanceLeaseYear(supabase, 'co', 'user-1', INPUT)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('commit_finance_lease_year', {
      p_company_id: 'co',
      p_fiscal_period_id: 'fp-2026',
      p_starts: [{ lease_id: 'lease-1', entry_id: 'start-1' }],
      p_year_end_entry_id: 'year-end-1',
      p_actor_type: null,
      p_actor_label: null,
    })
    expect(result.starts).toEqual([expect.objectContaining({ id: 'start-1', voucher_number: 7 })])
    expect(result.yearEnd).toMatchObject({ id: 'year-end-1', voucher_number: 8 })
    expect(updates()).toEqual([])
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'journal_entry.committed' }))
  })

  it('sends a year with no adjustment as a null year-end', async () => {
    const { supabase, rpc } = makeSupabase(null)
    const result = await commitFinanceLeaseYear(supabase, 'co', 'user-1', { fiscalPeriodId: 'fp-2026', starts: [], yearEnd: null })
    expect(rpc).toHaveBeenCalledWith('commit_finance_lease_year', expect.objectContaining({ p_starts: [], p_year_end_entry_id: null }))
    expect(result).toEqual({ starts: [], yearEnd: null })
    expect(emit).not.toHaveBeenCalled()
  })

  it.each(['FINANCE_LEASE_YEAR_ALREADY_POSTED', 'FINANCE_LEASE_NOT_K3', 'FINANCE_LEASE_NOT_ENABLED', 'FINANCE_LEASE_STALE'] as const)(
    'answers %s as a refusal, cancels every draft and announces nothing',
    async (message) => {
      const { supabase, updates } = makeSupabase({ code: 'PT409', message })
      const error = await commitFinanceLeaseYear(supabase, 'co', 'user-1', INPUT).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(FinanceLeaseRefusedError)
      expect(error).toMatchObject({ reason: message })
      expect(updates()).toEqual([{ status: 'cancelled' }, { status: 'cancelled' }])
      expect(emit).not.toHaveBeenCalled()
    },
  )

  it('answers any other failure as a database error, with every draft cancelled', async () => {
    const { supabase, updates } = makeSupabase({ code: '23514', message: 'Cannot book finance leases in a locked or closed fiscal period' })
    const error = await commitFinanceLeaseYear(supabase, 'co', 'user-1', INPUT).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(BookkeepingDatabaseError)
    expect(error).toMatchObject({ code: 'PERIOD_LOCKED' })
    expect(updates()).toEqual([{ status: 'cancelled' }, { status: 'cancelled' }])
    expect(emit).not.toHaveBeenCalled()
  })
})
