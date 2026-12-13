/**
 * Half of a month end's currency revaluation pair is undone only whole: a
 * storno on the half's own date, then the month end revalued again
 * (executeMonthlyCurrencyRevaluation). The engine's storno and the storno
 * service's rättelse refuse the rest by name before anything is written:
 *
 * - reverseEntry: a storno dated another day than the half's own, and a
 *   storno of the återföring while its revaluation stands on a month end that
 *   takes no write (MonthlyRevaluationStornoRefusedError). Only the year-end
 *   close dates a half's storno on the balansdag (monthEndPairRepair).
 * - correctEntry and recordateEntry: any rättelse of a half
 *   (MonthlyRevaluationCorrectionRefusedError).
 *
 * The inline rättelse functions refuse the same in SQL (migration
 * 20261210021600, tests/pg/inline-rattelse-month-end-revaluation-pair.pg.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { reverseEntry } from '../engine'
import type { CommitActor } from '../actor-context'
import { runWithActor } from '../actor-context-node'
import { correctEntry, recordateEntry } from '@/lib/core/bookkeeping/storno-service'
import {
  BookkeepingDatabaseError,
  EntryAlreadyReversedError,
  MonthlyRevaluationCorrectionRefusedError,
  MonthlyRevaluationStornoRefusedError,
  monthlyRevaluationStornoRefusedDetails,
} from '../errors'

type Row = Record<string, unknown>

type RpcError = { message: string; code?: string; details?: string; hint?: string }

/**
 * Table-routed mock: a read answers the table's rows that match its eq, in,
 * lte and gte filters (a column the row lacks matches); every insert, update and
 * RPC is recorded, and an RPC fails (with `rpcError` for the storno of a
 * half), so a test reads how far the engine got. `ceilingReadError` fails the
 * unattended ceiling's look-up of a verifikat in its company (select('id'),
 * maybeSingle).
 */
function makeSupabase(
  tables: Record<string, Row[]>,
  rpcError: RpcError = { message: 'stop here' },
  ceilingReadError?: RpcError,
) {
  const writes: string[] = []
  const from = vi.fn((table: string) => {
    const filters: Array<(row: Row) => boolean> = []
    const b: Record<string, unknown> = {}
    let columns: unknown
    for (const m of ['neq', 'order', 'limit', 'is', 'not', 'or']) b[m] = vi.fn().mockReturnValue(b)
    b.select = vi.fn((selected?: unknown) => {
      columns = selected
      return b
    })
    b.in = vi.fn((column: string, values: unknown[]) => {
      filters.push((row) => !(column in row) || values.includes(row[column]))
      return b
    })
    b.eq = vi.fn((column: string, value: unknown) => {
      filters.push((row) => !(column in row) || row[column] === value)
      return b
    })
    b.lte = vi.fn((column: string, value: string) => {
      filters.push((row) => !(column in row) || String(row[column]) <= value)
      return b
    })
    b.gte = vi.fn((column: string, value: string) => {
      filters.push((row) => !(column in row) || String(row[column]) >= value)
      return b
    })
    for (const m of ['insert', 'update', 'delete', 'upsert']) {
      b[m] = vi.fn(() => {
        writes.push(`${table}.${m}`)
        return b
      })
    }
    const rows = () => (tables[table] ?? []).filter((row) => filters.every((matches) => matches(row)))
    b.single = vi.fn(async () => ({ data: rows()[0] ?? null, error: null }))
    b.maybeSingle = vi.fn(async () =>
      ceilingReadError && table === 'journal_entries' && columns === 'id'
        ? { data: null, error: ceilingReadError }
        : { data: rows()[0] ?? null, error: null },
    )
    b.then = (resolve: (value: unknown) => void) => resolve({ data: rows(), error: null })
    return b
  })
  const rpc = vi.fn(async (fn: string, _args?: Record<string, unknown>) => {
    writes.push(`rpc:${fn}`)
    return { data: null, error: fn === 'commit_month_end_revaluation_half_storno' ? rpcError : { message: 'stop here' } }
  })
  return { supabase: { from, rpc } as never, writes, rpc }
}

const FY_2026 = {
  id: 'fy-2026', company_id: 'company-1', name: '2026',
  period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null,
}

function revaluation(fields: Row): Row {
  return {
    id: 'june',
    company_id: 'company-1',
    status: 'posted',
    fiscal_period_id: 'fy-2026',
    voucher_series: 'A',
    voucher_number: 1,
    entry_date: '2026-06-30',
    description: 'Omvärdering utländsk valuta 2026-06-30 (månadsskifte)',
    source_type: 'currency_revaluation',
    source_id: null,
    reverses_id: null,
    correction_of_id: null,
    lines: [
      { account_number: '1510', debit_amount: 625, credit_amount: 0 },
      { account_number: '3960', debit_amount: 0, credit_amount: 625 },
    ],
    ...fields,
  }
}

const JUNE = revaluation({})
const JUNE_BACK = revaluation({
  id: 'june-back',
  voucher_number: 2,
  entry_date: '2026-07-01',
  description: 'Återföring omvärdering utländsk valuta 2026-06-30 (månadsskifte)',
  source_id: 'june',
  lines: [
    { account_number: '1510', debit_amount: 0, credit_amount: 625 },
    { account_number: '3960', debit_amount: 625, credit_amount: 0 },
  ],
})

/** The books of one year with June's pair, the lock date at `lockedThrough`. */
function books(
  lockedThrough: string | null,
  entries: Row[] = [JUNE, JUNE_BACK],
  rpcError?: RpcError,
  ceilingReadError?: RpcError,
) {
  return makeSupabase(
    {
    journal_entries: entries,
    fiscal_periods: [FY_2026],
    company_settings: [{ company_id: 'company-1', bookkeeping_locked_through: lockedThrough, lock_date: null }],
    chart_of_accounts: [
      { id: 'acc-1510', account_number: '1510', is_active: true },
      { id: 'acc-3960', account_number: '3960', is_active: true },
    ],
    },
    rpcError,
    ceilingReadError,
  )
}

const refusal = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error)

beforeEach(() => {
  vi.clearAllMocks()
})

describe('reverseEntry on half of a month end currency revaluation pair', () => {
  it('refuses a storno of either half dated off its own date, before any write', async () => {
    const { supabase, writes } = books(null)

    const revaluationMoved = await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'june', '2026-07-15'))
    expect(revaluationMoved).toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
    expect(revaluationMoved).toMatchObject({
      code: 'FX_MONTHLY_REVALUATION_STORNO_REFUSED',
      journalEntryId: 'june',
      reason: 'own_date_only',
      entryDate: '2026-06-30',
      date: '2026-07-15',
    })

    const turnBackMoved = await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'june-back', '2026-12-31'))
    expect(turnBackMoved).toMatchObject({ reason: 'own_date_only', entryDate: '2026-07-01', date: '2026-12-31' })
    expect(writes).toEqual([])
  })

  it('refuses the återföring while its revaluation stands on a month end behind the lock date, before any write', async () => {
    // The lock date at the month end: the revaluation cannot be stornoed or
    // booked again there, so the pair stands whole.
    const { supabase, writes } = books('2026-06-30')

    const err = await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'june-back'))

    expect(err).toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
    expect(err).toMatchObject({ reason: 'month_end_locked', entryDate: '2026-07-01', date: '2026-06-30' })
    expect(writes).toEqual([])
  })

  it.each([
    ['the month end is open', null, JUNE],
    ['its revaluation is stornoed already', '2026-06-30', { ...JUNE, status: 'reversed' }],
  ])('lets the återföring be stornoed on its own date when %s', async (_when, lockedThrough, june) => {
    const { supabase, writes } = books(lockedThrough, [june, JUNE_BACK])

    const err = await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'june-back', '2026-07-01'))

    expect(err).not.toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
    // The guard let it through: the engine went on to its first write.
    expect(writes[0]).toMatch(/^(rpc:|journal_entries\.insert)/)
  })

  it('lets the year-end close date the storno of a half left standing on the balansdag', async () => {
    const { supabase, writes } = books(null, [{ ...JUNE, status: 'reversed' }, JUNE_BACK])

    const err = await refusal(
      reverseEntry(supabase, 'company-1', 'user-1', 'june-back', '2026-12-31', { monthEndPairRepair: true }),
    )

    expect(err).not.toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
    expect(writes[0]).toMatch(/^(rpc:|journal_entries\.insert)/)
  })

  it("leaves alone a revaluation on a month end that no återföring turns back: the year's revaluation run on a mid-year date", async () => {
    const { supabase, writes } = books(null, [JUNE])

    const err = await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'june', '2026-07-15'))

    expect(err).not.toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
    expect(writes[0]).toMatch(/^(rpc:|journal_entries\.insert)/)
  })

  it('leaves a currency revaluation of another shape alone', async () => {
    const midMonth = revaluation({ id: 'mid-june', entry_date: '2026-06-15' })
    const { supabase, writes } = books(null, [midMonth])

    const err = await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'mid-june', '2026-07-15'))

    expect(err).not.toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
    expect(writes[0]).toMatch(/^(rpc:|journal_entries\.insert)/)
  })
})

describe('the storno of half of a month end currency revaluation pair is posted and marked in one transaction', () => {
  it('goes through commit_month_end_revaluation_half_storno, never the generic commit and a mark of its own', async () => {
    const { supabase, writes, rpc } = books(null)

    await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'june'))

    expect(writes).toContain('rpc:commit_month_end_revaluation_half_storno')
    expect(writes).not.toContain('rpc:commit_journal_entry')
    expect(writes).not.toContain('journal_entries.update')
    expect(rpc.mock.calls.find(([fn]) => fn === 'commit_month_end_revaluation_half_storno')?.[1]).toMatchObject({
      p_company_id: 'company-1',
      p_balansdag: false,
    })
  })

  it("the year's revaluation on its balansdag asks for its repair by name", async () => {
    const { supabase, rpc } = books(null, [{ ...JUNE, status: 'reversed' }, JUNE_BACK])

    await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'june-back', '2026-12-31', { monthEndPairRepair: true }))

    expect(rpc.mock.calls.find(([fn]) => fn === 'commit_month_end_revaluation_half_storno')?.[1]).toMatchObject({
      p_balansdag: true,
    })
  })

  it('answers the date rules as the function read them under its locks, by name', async () => {
    // A lock date saved over the month end after reverseEntry asked.
    const { supabase } = books(null, [JUNE, JUNE_BACK], {
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_STORNO_REFUSED',
      details: 'month_end_locked',
      hint: '2026-06-30',
    })

    const err = await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'june-back'))

    expect(err).toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
    expect(err).toMatchObject({ journalEntryId: 'june-back', reason: 'month_end_locked', entryDate: '2026-07-01', date: '2026-06-30' })
  })

  it("answers a half's storno beside the year's own revaluation by name, naming that revaluation, and cancels its draft", async () => {
    // The year valued on its balansdag: the function refuses under its locks.
    const { supabase, writes } = books(null, [JUNE, JUNE_BACK], {
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_STORNO_REFUSED',
      details: 'year_revaluation_stands',
      hint: '2026-12-31 year-valuation',
    })

    const err = await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'june'))

    expect(err).toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
    expect(err).toMatchObject({
      journalEntryId: 'june',
      reason: 'year_revaluation_stands',
      entryDate: '2026-06-30',
      date: '2026-12-31',
      yearRevaluationId: 'year-valuation',
    })
    expect(monthlyRevaluationStornoRefusedDetails(err as MonthlyRevaluationStornoRefusedError)).toEqual({
      journal_entry_id: 'june',
      reason: 'year_revaluation_stands',
      entry_date: '2026-06-30',
      year_revaluation_date: '2026-12-31',
      year_revaluation_id: 'year-valuation',
    })
    expect(writes).toContain('rpc:cancel_orphaned_entry')
  })

  it('answers a half another storno took back first as already reversed, and cancels its own draft', async () => {
    const { supabase, writes } = books(null, [JUNE, JUNE_BACK], {
      code: 'PT409',
      message: 'FX_MONTHLY_REVALUATION_HALF_STORNOED',
      details: 'june',
    })

    const err = await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'june'))

    expect(err).toBeInstanceOf(EntryAlreadyReversedError)
    expect(writes).toContain('rpc:cancel_orphaned_entry')
  })

  it("cancels its draft and posts nothing when the key's ceiling cannot read it: no number is drawn", async () => {
    const timeout = { message: 'canceling statement due to statement timeout', code: '57014' }
    const { supabase, writes } = books(null, [JUNE, JUNE_BACK], undefined, timeout)
    const key: CommitActor = { type: 'api_key', label: 'Bokföringsrobot', unattendedCommitLimit: 10000 }

    const err = await refusal(runWithActor(key, () => reverseEntry(supabase, 'company-1', 'user-1', 'june')))

    expect(err).toBeInstanceOf(BookkeepingDatabaseError)
    expect(err).toMatchObject({ operation: 'post_reversal_entry', pgCode: '57014' })
    // Cancelled through the gated door, as on any refused post; the function
    // that draws the number was never called.
    expect(writes).toContain('rpc:cancel_orphaned_entry')
    expect(writes).not.toContain('rpc:commit_month_end_revaluation_half_storno')
  })

  it('a storno of any other verifikat goes through the generic commit as before', async () => {
    const midMonth = revaluation({ id: 'mid-june', entry_date: '2026-06-15' })
    const { supabase, writes } = books(null, [midMonth])

    await refusal(reverseEntry(supabase, 'company-1', 'user-1', 'mid-june'))

    expect(writes).toContain('rpc:commit_journal_entry')
    expect(writes).not.toContain('rpc:commit_month_end_revaluation_half_storno')
  })

  it('monthEndPairRepairDraft returns the storno as a draft: nothing is committed', async () => {
    const { supabase, writes } = books(null, [{ ...JUNE, status: 'reversed' }, JUNE_BACK])

    await reverseEntry(supabase, 'company-1', 'user-1', 'june-back', undefined, { monthEndPairRepairDraft: true })

    expect(writes).toContain('journal_entries.insert')
    expect(writes.filter((write) => write.startsWith('rpc:'))).toEqual([])
  })

  it('monthEndPairRepairDraft is refused for a verifikat that is no half, before any write', async () => {
    const midMonth = revaluation({ id: 'mid-june', entry_date: '2026-06-15' })
    const { supabase, writes } = books(null, [midMonth])

    await expect(
      reverseEntry(supabase, 'company-1', 'user-1', 'mid-june', undefined, { monthEndPairRepairDraft: true }),
    ).rejects.toThrow('monthEndPairRepairDraft')
    expect(writes).toEqual([])
  })
})

describe('a rättelse of half of a month end currency revaluation pair', () => {
  const corrected = [
    { account_number: '1510', debit_amount: 700, credit_amount: 0 },
    { account_number: '3960', debit_amount: 0, credit_amount: 700 },
  ]

  it.each([
    ['its revaluation', JUNE],
    ['its återföring', JUNE_BACK],
  ])('correctEntry refuses %s before any write', async (_half, original) => {
    const { supabase, writes } = books(null)

    const err = await refusal(
      correctEntry(supabase, 'company-1', 'user-1', original.id as string, corrected, { preloadedOriginal: original as never }),
    )

    expect(err).toBeInstanceOf(MonthlyRevaluationCorrectionRefusedError)
    expect(err).toMatchObject({ code: 'FX_MONTHLY_REVALUATION_CORRECTION_REFUSED', journalEntryId: original.id })
    expect(writes).toEqual([])
  })

  it.each([
    ['its revaluation', 'june', '2026-06-29'],
    ['its återföring', 'june-back', '2026-07-02'],
  ])('recordateEntry refuses %s before any write', async (_half, entryId, newDate) => {
    const { supabase, writes } = books(null)

    const err = await refusal(recordateEntry(supabase, 'company-1', 'user-1', entryId, newDate))

    expect(err).toBeInstanceOf(MonthlyRevaluationCorrectionRefusedError)
    expect(err).toMatchObject({ journalEntryId: entryId })
    expect(writes).toEqual([])
  })

  it('correctEntry refuses the revaluation also once its återföring is stornoed: the pair is undone whole', async () => {
    const { supabase, writes } = books(null, [JUNE, { ...JUNE_BACK, status: 'reversed' }])

    const err = await refusal(
      correctEntry(supabase, 'company-1', 'user-1', 'june', corrected, { preloadedOriginal: JUNE as never }),
    )

    expect(err).toBeInstanceOf(MonthlyRevaluationCorrectionRefusedError)
    expect(writes).toEqual([])
  })

  it('correctEntry and recordateEntry do not refuse this way a revaluation on a month end that no återföring turns back', async () => {
    const { supabase } = books(null, [JUNE])

    const correction = await refusal(
      correctEntry(supabase, 'company-1', 'user-1', 'june', corrected, { preloadedOriginal: JUNE as never }),
    )
    const moved = await refusal(recordateEntry(supabase, 'company-1', 'user-1', 'june', '2026-06-29'))

    expect(correction).not.toBeInstanceOf(MonthlyRevaluationCorrectionRefusedError)
    expect(moved).not.toBeInstanceOf(MonthlyRevaluationCorrectionRefusedError)
  })

  it("correctEntry does not refuse the year-end close's own revaluation on the balansdag this way", async () => {
    const balansdag = revaluation({ id: 'december', entry_date: '2026-12-31' })
    const { supabase } = books(null, [balansdag])

    const err = await refusal(
      correctEntry(supabase, 'company-1', 'user-1', 'december', corrected, { preloadedOriginal: balansdag as never }),
    )

    expect(err).not.toBeInstanceOf(MonthlyRevaluationCorrectionRefusedError)
  })
})
