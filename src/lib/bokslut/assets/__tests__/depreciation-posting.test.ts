/**
 * commitAnnualPostings(): one atomic posting per asset (issue #2779).
 *
 * The old shape called createJournalEntry() and then wrote the
 * depreciation_schedules row in a second statement, so a failure in between
 * left a posted voucher with no register row. The voucher and the link are now
 * one engine commit backed by one database transaction
 * (commitAssetDepreciation, after the draft the posting port makes); these
 * tests pin that this module issues no register write of its own, and how a
 * batch behaves when the database refuses one asset.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Asset } from '@/types'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
}))

let drafts = 0
const createDraftEntry = vi.fn(async (_s: unknown, _c: unknown, _u: unknown, input: { fiscal_period_id: string }) => ({
  id: `draft-${++drafts}`,
  fiscal_period_id: input.fiscal_period_id,
}))
const commitAssetDepreciation = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  createDraftEntry: (...args: Parameters<typeof createDraftEntry>) => createDraftEntry(...args),
  commitAssetDepreciation: (...args: unknown[]) => commitAssetDepreciation(...args),
}))

const listAssets = vi.fn()
vi.mock('../asset-service', () => ({
  listAssets: (...args: unknown[]) => listAssets(...args),
}))

const { commitAnnualPostings } = await import('../depreciation-engine')
const { AccountsNotInChartError, AssetDepreciationRefusedError, BookkeepingDatabaseError } = await import(
  '@/lib/bookkeeping/errors'
)
const { errorResponse } = await import('@/lib/errors/get-structured-error')
const { getErrorMessage } = await import('@/lib/errors/get-error-message')

function makeAsset(id: string, name: string): Asset {
  return {
    id,
    user_id: 'u',
    company_id: 'co',
    name,
    category: 'equipment',
    acquisition_date: '2026-01-01',
    acquisition_cost: 100000,
    salvage_value: 0,
    useful_life_months: 60,
    depreciation_method: 'linear',
    bas_asset_account: '1220',
    bas_accumulated_account: '1229',
    bas_expense_account: '7832',
    restvarde_target: null,
    disposed_at: null,
    disposed_proceeds: null,
    disposal_type: null,
    disposal_journal_entry_id: null,
    disposed_proceeds_vat: 0,
    disposed_vat_treatment: null,
    jamkning_amount: 0,
    jamkning_remaining_months: null,
    jamkning_total_months: null,
    jamkning_original_input_vat: null,
    k3_components: null,
    notes: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }
}

type ScheduleRow = { id: string; asset_id: string; journal_entry_id: string | null }

/** Serves proposeAnnualPostings()'s three reads and the chart of accounts
 *  (every BAS account, but for the deactivated ones), and records every call,
 *  so a test can prove this module never writes to the register itself. */
function makeSupabase(currentSchedules: ScheduleRow[] = [], deactivated: string[] = []) {
  const calls: { table: string; method: string }[] = []
  let scheduleReads = 0
  let chartReads = 0
  const chain = (table: string, result: unknown): unknown =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(result)
          return () => {
            calls.push({ table, method: String(prop) })
            return chain(table, result)
          }
        },
      },
    )
  const supabase = {
    from: vi.fn((table: string) => {
      if (table === 'fiscal_periods') {
        return chain(table, {
          data: { id: 'period-1', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' },
          error: null,
        })
      }
      if (table === 'depreciation_schedules') {
        scheduleReads += 1
        // 1st read: current period rows. 2nd: prior posted rows (none).
        return chain(table, { data: scheduleReads === 1 ? currentSchedules : [], error: null })
      }
      if (table === 'chart_of_accounts') {
        chartReads += 1
        // 1st read: the active accounts. 2nd: the rows of those missing there.
        return chain(table, {
          data: chartReads === 1 ? [] : deactivated.map((account_number) => ({ account_number, is_active: false })),
          error: null,
        })
      }
      return chain(table, { data: null, error: null })
    }),
  }
  const writes = () =>
    calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))
  return { supabase: supabase as never, writes }
}

const posted = (entryId: string, scheduleId: string, voucherNumber?: number) => ({
  entry: { id: entryId, status: 'posted', voucher_series: 'A', voucher_number: voucherNumber },
  scheduleId,
})

beforeEach(() => {
  vi.clearAllMocks()
  drafts = 0
})

describe('commitAnnualPostings', () => {
  it('posts each asset as a draft and ONE atomic commit, and writes nothing to the register itself', async () => {
    listAssets.mockResolvedValue([makeAsset('a1', 'Maskin'), makeAsset('a2', 'Truck')])
    commitAssetDepreciation
      .mockResolvedValueOnce(posted('je-1', 'sched-1'))
      .mockResolvedValueOnce(posted('je-2', 'sched-2'))
    const { supabase, writes } = makeSupabase()

    const result = await commitAnnualPostings(supabase, 'co', 'user-1', 'period-1')

    expect(result.posted.map((p) => [p.assetId, p.entry.id, p.scheduleId])).toEqual([
      ['a1', 'je-1', 'sched-1'],
      ['a2', 'je-2', 'sched-2'],
    ])
    expect(result.skipped).toEqual([])
    // The regression itself: no second statement. The link is the RPC's job.
    expect(writes()).toEqual([])

    const [, companyId, userId, input] = createDraftEntry.mock.calls[0]
    const [, commitCompanyId, commitUserId, draft, link] = commitAssetDepreciation.mock.calls[0]
    expect([companyId, userId, commitCompanyId, commitUserId]).toEqual(['co', 'user-1', 'co', 'user-1'])
    expect(draft).toEqual({ id: 'draft-1', fiscal_period_id: 'period-1' })
    expect(input).toMatchObject({
      fiscal_period_id: 'period-1',
      entry_date: '2026-12-31',
      source_type: 'year_end',
      description: 'Planenlig avskrivning 2026: Maskin',
      lines: [
        { account_number: '7832', debit_amount: 20000, credit_amount: 0 },
        { account_number: '1229', debit_amount: 0, credit_amount: 20000 },
      ],
    })
    // The register records exactly what the voucher books.
    expect(link).toEqual({
      asset_id: 'a1', planned_depreciation: 20000,
      opening_accumulated_depreciation: 0, opening_depreciation_date: null,
    })
  })

  it('carries the opening snapshot used by the proposal into the atomic posting', async () => {
    listAssets.mockResolvedValue([{
      ...makeAsset('a1', 'Maskin'),
      opening_accumulated_depreciation: 10000,
      opening_depreciation_date: '2026-06-30',
    }])
    commitAssetDepreciation.mockResolvedValueOnce(posted('je-1', 'sched-1'))
    const { supabase } = makeSupabase()
    await commitAnnualPostings(supabase, 'co', 'user-1', 'period-1')
    expect(commitAssetDepreciation.mock.calls[0][4]).toMatchObject({
      opening_accumulated_depreciation: 10000,
      opening_depreciation_date: '2026-06-30',
    })
  })

  it('skips an asset the proposal already shows as posted, without calling the engine', async () => {
    listAssets.mockResolvedValue([makeAsset('a1', 'Maskin')])
    const { supabase } = makeSupabase([{ id: 'sched-1', asset_id: 'a1', journal_entry_id: 'je-old' }])

    const result = await commitAnnualPostings(supabase, 'co', 'user-1', 'period-1')

    expect(result).toEqual({ posted: [], skipped: [{ assetId: 'a1', reason: 'already_posted' }] })
    expect(createDraftEntry).not.toHaveBeenCalled()
    expect(commitAssetDepreciation).not.toHaveBeenCalled()
  })

  it('skips an asset someone else posted first and carries on with the rest of the batch', async () => {
    listAssets.mockResolvedValue([makeAsset('a1', 'Maskin'), makeAsset('a2', 'Truck')])
    commitAssetDepreciation
      .mockRejectedValueOnce(new AssetDepreciationRefusedError('already_posted'))
      .mockResolvedValueOnce(posted('je-2', 'sched-2'))
    const { supabase } = makeSupabase()

    const result = await commitAnnualPostings(supabase, 'co', 'user-1', 'period-1')

    expect(result.skipped).toEqual([{ assetId: 'a1', reason: 'already_posted' }])
    expect(result.posted.map((p) => p.assetId)).toEqual(['a2'])
  })

  it('skips an asset that was deleted while its posting waited on the row lock', async () => {
    listAssets.mockResolvedValue([makeAsset('a1', 'Maskin'), makeAsset('a2', 'Truck')])
    commitAssetDepreciation
      .mockRejectedValueOnce(new AssetDepreciationRefusedError('asset_not_found'))
      .mockResolvedValueOnce(posted('je-2', 'sched-2'))
    const { supabase } = makeSupabase()

    const result = await commitAnnualPostings(supabase, 'co', 'user-1', 'period-1')

    expect(result.skipped).toEqual([{ assetId: 'a1', reason: 'asset_not_found' }])
    expect(result.posted.map((p) => p.assetId)).toEqual(['a2'])
  })

  it('does not swallow a real failure: a locked period stops the batch', async () => {
    listAssets.mockResolvedValue([makeAsset('a1', 'Maskin'), makeAsset('a2', 'Truck')])
    commitAssetDepreciation.mockRejectedValueOnce(new Error('Cannot post in a locked period'))
    const { supabase } = makeSupabase()

    await expect(commitAnnualPostings(supabase, 'co', 'user-1', 'period-1')).rejects.toThrow(
      /locked period/,
    )
    expect(commitAssetDepreciation).toHaveBeenCalledTimes(1)
  })

  // Each asset gets a verifikat of its own: an account missing for the last one
  // stopped the batch with the others posted.
  it('posts nothing when an account is missing for one of the assets, and names every missing one', async () => {
    const assets = [
      makeAsset('a1', 'Maskin'),
      { ...makeAsset('a2', 'Truck'), bas_expense_account: '7834' },
      { ...makeAsset('a3', 'Dator'), bas_accumulated_account: '1237' },
    ]
    listAssets.mockResolvedValue(assets)
    commitAssetDepreciation.mockResolvedValue(posted('je-1', 'sched-1'))

    // 7834 is switched off in the company's chart, and BAS has no 1237.
    await expect(
      commitAnnualPostings(makeSupabase([], ['7834']).supabase, 'co', 'user-1', 'period-1'),
    ).rejects.toMatchObject({ code: 'ACCOUNTS_NOT_IN_CHART', accountNumbers: ['1237', '7834'] })
    expect(createDraftEntry).not.toHaveBeenCalled()

    // An asset that is not posted now needs no account.
    const result = await commitAnnualPostings(
      makeSupabase([{ id: 'sched-3', asset_id: 'a3', journal_entry_id: 'je-old' }], ['7834']).supabase,
      'co', 'user-1', 'period-1', { assetIds: ['a1', 'a3'] },
    )
    expect(result.posted.map((p) => p.assetId)).toEqual(['a1'])
  })

  /** The third asset fails after the first two were posted. */
  async function stopAtThird(error: Error) {
    listAssets.mockResolvedValue([makeAsset('a1', 'Maskin'), makeAsset('a2', 'Truck'), makeAsset('a3', 'Dator')])
    commitAssetDepreciation
      .mockResolvedValueOnce(posted('je-1', 'sched-1', 12))
      .mockResolvedValueOnce(posted('je-2', 'sched-2', 13))
      .mockRejectedValueOnce(error)
    return commitAnnualPostings(makeSupabase().supabase, 'co', 'user-1', 'period-1').then(
      () => expect.unreachable('the batch stops'),
      (err: unknown) => err,
    )
  }
  const log = { error: vi.fn(), warn: vi.fn() }

  it('names what it posted before an asset failed, and why it stopped', async () => {
    const cause = new AccountsNotInChartError(['7832'])
    const err = await stopAtThird(cause)

    expect(err).toMatchObject({
      cause,
      postedIds: { depreciation_a1: 'je-1', depreciation_a2: 'je-2' },
    })
    const response = errorResponse(err, log)
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.error.code).toBe('VOUCHER_POSTED_THEN_FAILED')
    // What the year-end page shows, in both languages.
    expect(getErrorMessage(body)).toMatch(/^Redan bokfört: A12, A13\. Det ska inte bokföras igen\. .*Dator: .*7832.* Kör om för resten\.$/)
    expect(getErrorMessage(body, { locale: 'en' })).toMatch(/^Already posted: A12, A13\. Do not book them again\. .*Dator: .*7832.* Run it again for the rest\.$/)
  })

  it("keeps the database's words out of that answer", async () => {
    const err = await stopAtThird(
      new BookkeepingDatabaseError('commit_asset_depreciation', 'canceling statement due to statement timeout', '57014'),
    )
    const body = await errorResponse(err, log).json()
    expect(body.error.message).toContain('A12, A13')
    expect(JSON.stringify(body)).not.toContain('canceling statement')
  })

  it('counts an asset whose verifikat was posted but could not be read back', async () => {
    const err = await stopAtThird(
      new BookkeepingDatabaseError('fetch_asset_depreciation_entry', 'fetch failed', undefined, 'je-3'),
    )
    expect(err).toMatchObject({
      // The last one: nothing is left to run again for.
      message: 'Redan bokfört: A12, A13, avskrivningen på Dator. Det ska inte bokföras igen.',
      postedIds: { depreciation_a1: 'je-1', depreciation_a2: 'je-2', depreciation_a3: 'je-3' },
    })
  })

  // Answered as any other posted verifikat, it said not to do it again, and
  // the assets after it were never booked.
  it('says to run it again for the rest when the first asset itself was posted and not read back', async () => {
    listAssets.mockResolvedValue([makeAsset('a1', 'Maskin'), makeAsset('a2', 'Truck')])
    commitAssetDepreciation.mockRejectedValueOnce(
      new BookkeepingDatabaseError('fetch_asset_depreciation_entry', 'fetch failed', undefined, 'je-1'),
    )

    await expect(commitAnnualPostings(makeSupabase().supabase, 'co', 'user-1', 'period-1')).rejects.toMatchObject({
      message: 'Redan bokfört: avskrivningen på Maskin. Det ska inte bokföras igen. Kör om för resten.',
      postedIds: { depreciation_a1: 'je-1' },
    })
  })

  it('ends the reason with a full stop when it has none', async () => {
    const err = await stopAtThird(Object.assign(new Error('Räkenskapsåret är låst'), { code: 'P0001' }))
    expect((err as Error).message).toMatch(/Dator: [^]*[^.]\. Kör om för resten\.$/)
  })

  it('honours the assetIds filter', async () => {
    listAssets.mockResolvedValue([makeAsset('a1', 'Maskin'), makeAsset('a2', 'Truck')])
    commitAssetDepreciation.mockResolvedValueOnce(posted('je-2', 'sched-2'))
    const { supabase } = makeSupabase()

    const result = await commitAnnualPostings(supabase, 'co', 'user-1', 'period-1', {
      assetIds: ['a2'],
    })

    expect(result.posted.map((p) => p.assetId)).toEqual(['a2'])
    expect(commitAssetDepreciation).toHaveBeenCalledTimes(1)
  })
})
