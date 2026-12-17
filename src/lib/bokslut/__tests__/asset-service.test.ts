
import { describe, it, expect, vi } from 'vitest'
import {
  AssetAccountsNotDistinctError,
  AssetCorrectionBlockedError,
  DEFAULT_ACCOUNTS_BY_CATEGORY,
  createAsset,
  defaultAccountsForCategory,
  disposalAccounts,
  updateAsset,
} from '../assets/asset-service'
import { BAS_RANGES_BY_CATEGORY, inBasRange } from '../assets/asset-account-ranges'
import { CreateAssetSchema } from '../assets/asset-api'
import { getBASReference } from '@/lib/bookkeeping/bas-reference'
import type { AccountingFramework, Asset, AssetCategory } from '@/types'

// The framework of the year the asset is acquired in (frameworkOnDate, the
// per-year resolver): the mocks below set it with the company row.
const frameworkOnDateMock = vi.hoisted(() => vi.fn(async (): Promise<'k2' | 'k3'> => 'k2'))
vi.mock('@/lib/bokslut/framework-for-year', () => ({
  frameworkOnDate: frameworkOnDateMock,
  frameworkForYear: vi.fn(async () => 'k2'),
}))
vi.mock('@/lib/company/accounting-framework', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/accounting-framework')>()),
  frameworkOnDate: frameworkOnDateMock,
}))

// crm#1452: the chart lookups are covered in assets/__tests__/asset-chart-accounts.test.ts.
vi.mock('../assets/asset-chart-accounts', () => ({
  chartAwareDefaultAccounts: vi.fn(async (_s: unknown, _c: unknown, _cat: unknown, defaults: unknown) => defaults),
  ensureAssetAccountsInChart: vi.fn(async () => undefined),
  unusableAssetAccounts: vi.fn(async () => []),
}))

describe('DEFAULT_ACCOUNTS_BY_CATEGORY', () => {
  it('maps every AssetCategory to a BAS-aligned account triple', () => {
    const expected = {
      immaterial: { asset: '1090', accumulated: '1099', expense: '7810' },
      building: { asset: '1110', accumulated: '1119', expense: '7821' },
      land: { asset: '1130', accumulated: '1118', expense: '7820' },
      land_improvement: { asset: '1150', accumulated: '1159', expense: '7824' },
      leasehold_improvement: { asset: '1120', accumulated: '1129', expense: '7840' },
      machinery: { asset: '1210', accumulated: '1219', expense: '7831' },
      equipment: { asset: '1220', accumulated: '1229', expense: '7832' },
      vehicle: { asset: '1226', accumulated: '1229', expense: '7832' },
      computer: { asset: '1224', accumulated: '1229', expense: '7832' },
      other_tangible: { asset: '1290', accumulated: '1299', expense: '7839' },
    } as const
    expect(DEFAULT_ACCOUNTS_BY_CATEGORY).toEqual(expected)
  })

  // The old guard here asserted accumulated = asset + 9. That arithmetic held
  // only while every category defaulted to a kontogrupp head, and BAS 2026
  // broke it: a non-production car (1226) and a non-production computer (1224)
  // both accumulate on 1229. Assert the property the convention was standing
  // in for instead, read off the catalogue: same kontogrupp, and a genuine
  // ackumulerade-avskrivningar account.
  it('pairs every default with an ackumulerade-avskrivningar account in the same kontogrupp', () => {
    for (const framework of ['k2', 'k3'] as const) {
      for (const cat of Object.keys(DEFAULT_ACCOUNTS_BY_CATEGORY) as AssetCategory[]) {
        const { asset, accumulated } = defaultAccountsForCategory(cat, framework)
        expect(asset, `${framework}/${cat}`).not.toBe(accumulated)
        expect(getBASReference(accumulated)?.account_group, `${framework}/${cat}`).toBe(
          getBASReference(asset)?.account_group,
        )
        // Mark is never depreciated: its accumulated account only ever
        // carries a write-down (ÅRL 4:5).
        expect(getBASReference(accumulated)?.account_name, `${framework}/${cat}`).toMatch(
          cat === 'land' ? /^Ackumulerade nedskrivningar/ : /^Ackumulerade avskrivningar/,
        )
      }
    }
  })

  // Regression guard for #2414. After the BAS 2026 catalogue update (#2413)
  // 1230/1240/1249/1250/1259/1260/1269 became "(Fritt konto ...)": accounts
  // with no prescribed meaning that every company is free to use for anything.
  // Defaulting a new asset onto one of them puts it in a bucket the SIE
  // reader, the INK2R mapping and the next accountant cannot interpret, which
  // is exactly what vehicle (1240/1249) and computer (1250/1259) did.
  it('never defaults to a free BAS account', () => {
    for (const framework of ['k2', 'k3'] as const) {
      for (const cat of Object.keys(DEFAULT_ACCOUNTS_BY_CATEGORY) as AssetCategory[]) {
        const { asset, accumulated, expense } = defaultAccountsForCategory(cat, framework)
        for (const account of [asset, accumulated, expense]) {
          expect(
            getBASReference(account)?.account_name,
            `${framework}/${cat}: ${account} is a free account`,
          ).not.toMatch(/[Ff]ritt konto/)
        }
      }
    }
  })

  it('expense accounts are in the 78xx range (planenliga avskrivningar)', () => {
    for (const cat of Object.keys(DEFAULT_ACCOUNTS_BY_CATEGORY) as Array<
      keyof typeof DEFAULT_ACCOUNTS_BY_CATEGORY
    >) {
      const expense = DEFAULT_ACCOUNTS_BY_CATEGORY[cat].expense
      expect(expense).toMatch(/^78\d{2}$/)
    }
  })

  // Regression guard for #755: 7833/7834 were referenced here but absent from
  // the BAS reference, so backfillStandardBASAccounts could not seed them and
  // annual depreciation threw AccountsNotInChartError. Every account in the
  // triple must resolve in BAS_REFERENCE: otherwise the lazy backfill silently
  // can't add it and the depreciation posting fails on minimal charts.
  it('every account in the triple exists in the BAS reference (backfillable)', () => {
    for (const framework of ['k2', 'k3'] as const) {
      for (const cat of Object.keys(DEFAULT_ACCOUNTS_BY_CATEGORY) as AssetCategory[]) {
        const { asset, accumulated, expense } = defaultAccountsForCategory(cat, framework)
        for (const account of [asset, accumulated, expense]) {
          expect(
            getBASReference(account),
            `${framework}/${cat}: ${account} missing from BAS reference`,
          ).toBeDefined()
        }
      }
    }
  })
})

describe('BAS_RANGES_BY_CATEGORY', () => {
  it('accepts every category default', () => {
    for (const framework of ['k2', 'k3'] as const) {
      for (const cat of Object.keys(DEFAULT_ACCOUNTS_BY_CATEGORY) as AssetCategory[]) {
        const { asset, accumulated, expense } = defaultAccountsForCategory(cat, framework)
        const ranges = BAS_RANGES_BY_CATEGORY[cat]
        expect(inBasRange(asset, ranges.asset), `${framework}/${cat}: ${asset}`).toBe(true)
        expect(
          inBasRange(accumulated, ranges.accumulated),
          `${framework}/${cat}: ${accumulated}`,
        ).toBe(true)
        expect(inBasRange(expense, ranges.expense), `${framework}/${cat}: ${expense}`).toBe(true)
      }
    }
  })

  // Prod carries assets booked on the pre-2026 bil- and datorkonton (30
  // computers on 1250/1259, 1 vehicle on 1240/1249 when #2414 was filed).
  // They keep their stored accounts: narrowing the window to the BAS 2026
  // accounts would make every later edit of those assets fail validation.
  it.each([
    ['vehicle' as const, '1240', '1249'],
    ['computer' as const, '1250', '1259'],
    ['vehicle' as const, '1216', '1219'],
    ['computer' as const, '1214', '1219'],
    ['equipment' as const, '1230', '1239'],
  ])('keeps %s assets on %s/%s valid', (category, asset, accumulated) => {
    const ranges = BAS_RANGES_BY_CATEGORY[category]
    expect(inBasRange(asset, ranges.asset)).toBe(true)
    expect(inBasRange(accumulated, ranges.accumulated)).toBe(true)
  })
})

// Installationer on the pre-2026 chart: 1230 with 1239 beside it, depreciated
// on 7833. A company that moves here from a system on that chart registers
// its installations as inventarier, the post they belong to.
describe('equipment on the pre-2026 installation accounts', () => {
  const base = {
    name: 'Fiberinstallation',
    category: 'equipment' as const,
    acquisition_date: '2024-05-01',
    acquisition_cost: 250_000,
    useful_life_months: 120,
  }

  it('takes 1230, 1239 and 7833', () => {
    expect(
      CreateAssetSchema.safeParse({
        ...base,
        bas_asset_account: '1230',
        bas_accumulated_account: '1239',
        bas_expense_account: '7833',
      }).success,
    ).toBe(true)
  })

  it('keeps refusing what is not inventarier', () => {
    expect(CreateAssetSchema.safeParse({ ...base, bas_asset_account: '1210' }).success).toBe(false)
    expect(CreateAssetSchema.safeParse({ ...base, bas_asset_account: '1240' }).success).toBe(false)
    expect(CreateAssetSchema.safeParse({ ...base, bas_accumulated_account: '1249' }).success).toBe(false)
    expect(
      CreateAssetSchema.safeParse({ ...base, category: 'machinery', bas_asset_account: '1230' }).success,
    ).toBe(false)
  })
})

// Förbättringsutgifter på annans fastighet: BAS 1120 with 1129 beside it,
// depreciated on 7840 (.claude/skills/swedish-asset-accounting/references/
// accounts-and-registry.md and depreciation.md, BAS expense accounts).
describe('leasehold_improvement', () => {
  const base = {
    name: 'Ombyggnad hyrd lokal',
    category: 'leasehold_improvement' as const,
    acquisition_date: '2026-03-01',
    acquisition_cost: 120_000,
    useful_life_months: 60,
  }

  it('takes 7840 as its depreciation account, which a building refuses', () => {
    expect(CreateAssetSchema.safeParse({ ...base, bas_expense_account: '7840' }).success).toBe(true)
    expect(
      CreateAssetSchema.safeParse({ ...base, category: 'building', bas_expense_account: '7840' }).success,
    ).toBe(false)
  })

  it('stays on the 112x accounts and the 784x depreciation accounts', () => {
    expect(
      CreateAssetSchema.safeParse({ ...base, bas_asset_account: '1120', bas_accumulated_account: '1129' }).success,
    ).toBe(true)
    expect(CreateAssetSchema.safeParse({ ...base, bas_asset_account: '1110' }).success).toBe(false)
    expect(CreateAssetSchema.safeParse({ ...base, bas_expense_account: '7821' }).success).toBe(false)
  })

  it('books a gain or loss on disposal as byggnader och mark do', () => {
    expect(disposalAccounts('leasehold_improvement')).toEqual(disposalAccounts('building'))
  })
})

/**
 * K2 (BFNAR 2016:10 punkt 10.4) forbids capitalizing EGENUPPARBETADE
 * immateriella tillgångar, which is what 1010/1019 carry. An ACQUIRED
 * intangible is lawful under K2 and belongs on 1090/1099
 * (.claude/skills/swedish-year-end-closing/references/k2-vs-k3.md:24, "Only
 * acquired intangibles may be recognized"), so the default has to follow the
 * company's framework rather than being one pair for everyone.
 */
describe('defaultAccountsForCategory', () => {
  // A purchased intangible is the acquired pair under K3 too; 1010/1019 are
  // the company's own development, opted into under the aktiveringsmodell.
  it('gives the egenupparbetade pair only for own development under K3', () => {
    expect(defaultAccountsForCategory('immaterial', 'k3')).toEqual({ asset: '1090', accumulated: '1099', expense: '7810' })
    expect(defaultAccountsForCategory('immaterial', 'k3', { internallyGenerated: true })).toEqual({
      asset: '1010',
      accumulated: '1019',
      expense: '7810',
    })
    expect(defaultAccountsForCategory('immaterial', 'k2', { internallyGenerated: true }).asset).toBe('1090')
  })

  it.each([['k2' as const], [null], [undefined]])(
    'gives the acquired pair 1090/1099 for immaterial when the framework is %s',
    (framework: AccountingFramework | null | undefined) => {
      expect(defaultAccountsForCategory('immaterial', framework)).toEqual({
        asset: '1090',
        accumulated: '1099',
        expense: '7810',
      })
    },
  )

  it('leaves 1090/1099 unflagged in the BAS chart, so the K2 gate passes them', () => {
    expect(getBASReference('1090')?.k2_excluded).toBe(false)
    expect(getBASReference('1099')?.k2_excluded).toBe(false)
    // Inside the 1010-1099 window the immaterial Zod/service range checks allow.
    expect('1090' >= '1010' && '1099' <= '1099').toBe(true)
  })

  it('is framework-independent for every tangible category', () => {
    const tangible: AssetCategory[] = [
      'building',
      'land_improvement',
      'leasehold_improvement',
      'machinery',
      'equipment',
      'vehicle',
      'computer',
      'other_tangible',
    ]
    for (const cat of tangible) {
      expect(defaultAccountsForCategory(cat, 'k2')).toEqual(DEFAULT_ACCOUNTS_BY_CATEGORY[cat])
      expect(defaultAccountsForCategory(cat, 'k3')).toEqual(DEFAULT_ACCOUNTS_BY_CATEGORY[cat])
    }
  })
})

describe('updateAsset: acquisition-basis correction guard', () => {
  function makeAssetRow(overrides: Partial<Asset> = {}): Asset {
    return {
      id: 'asset-1',
      user_id: 'u',
      company_id: 'co',
      name: 'reMarkable Paper Pro',
      category: 'computer',
      acquisition_date: '2025-04-19',
      acquisition_cost: 7999.2,
      salvage_value: 0,
      useful_life_months: 36,
      depreciation_method: 'linear',
      bas_asset_account: '1250',
      bas_accumulated_account: '1259',
      bas_expense_account: '7833',
      restvarde_target: null,
      disposed_at: null,
      disposed_proceeds: null,
      disposed_proceeds_vat: 0,
      disposed_vat_treatment: null,
      jamkning_amount: 0,
      jamkning_remaining_months: null,
      jamkning_total_months: null,
      jamkning_original_input_vat: null,
      k3_components: null,
      notes: null,
      created_at: '2026-06-11T00:00:00Z',
      updated_at: '2026-06-11T00:00:00Z',
      ...overrides,
    }
  }

  const asSupabase = (s: unknown) => s as Parameters<typeof updateAsset>[0]

  /**
   * Minimal Supabase mock that captures the final UPDATE payload. updateAsset's
   * correction guard touches four tables:
   *   - 'assets'                 → getAsset (.maybeSingle) and the update (.single)
   *   - 'depreciation_schedules' → hasPostedDepreciation (1st call, head {count})
   *                                then hasManualDepreciationPosted (2nd call,
   *                                .select('journal_entry_id') → {data})
   *   - 'journal_entries'        → hasManualDepreciationPosted entries step of the
   *                                two-step entry-lines fetch (lib/bookkeeping/entry-lines.ts)
   *   - 'journal_entry_lines'    → hasManualDepreciationPosted ledger scan → {data}
   */
  function mockForUpdate(
    asset: Asset,
    opts: {
      postedCount?: number
      otherAssetEntryIds?: string[]
      accumulatedCredits?: { journal_entry_id: string }[]
      accountingFramework?: AccountingFramework | null
      developmentModel?: 'expense' | 'capitalise' | null
    } = {},
  ) {
    const captured: { update: Record<string, unknown> | null } = { update: null }
    frameworkOnDateMock.mockResolvedValue(opts.accountingFramework === 'k3' ? 'k3' : 'k2')
    let schedCall = 0
    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'companies') {
          // Only read when a category change needs a framework-dependent
          // default (the immaterial category).
          const chain: Record<string, unknown> = {}
          chain.select = vi.fn(() => chain)
          chain.eq = vi.fn(() => chain)
          chain.single = vi.fn(async () => ({
            data: {
              accounting_framework: opts.accountingFramework ?? null,
              development_expenditure_model: opts.developmentModel ?? null,
            },
            error: null,
          }))
          return chain
        }
        if (table === 'depreciation_schedules') {
          schedCall += 1
          const isCountQuery = schedCall === 1
          const chain: Record<string, unknown> = {}
          chain.select = vi.fn(() => chain)
          chain.eq = vi.fn(() => chain)
          chain.neq = vi.fn(() => chain)
          chain.not = vi.fn(() => chain)
          chain.order = vi.fn(() => chain)
          chain.range = vi.fn(() => chain)
          chain.then = (resolve: (v: unknown) => void) =>
            resolve(
              isCountQuery
                ? { count: opts.postedCount ?? 0, error: null }
                : {
                    data: (opts.otherAssetEntryIds ?? []).map((id) => ({
                      journal_entry_id: id,
                    })),
                    error: null,
                  },
            )
          return chain
        }
        if (table === 'journal_entries') {
          // Entries step of the two-step fetch: derive the entry ids from the
          // line fixtures so the chunked line query has ids to ask for.
          const entryIds = [
            ...new Set((opts.accumulatedCredits ?? []).map((l) => l.journal_entry_id)),
          ]
          const chain: Record<string, unknown> = {}
          chain.select = vi.fn(() => chain)
          chain.eq = vi.fn(() => chain)
          chain.order = vi.fn(() => chain)
          chain.range = vi.fn(() => chain)
          chain.then = (resolve: (v: unknown) => void) =>
            resolve({
              data: entryIds.length > 0 ? entryIds.map((id) => ({ id })) : [{ id: 'entry-none' }],
              error: null,
            })
          return chain
        }
        if (table === 'journal_entry_lines') {
          const chain: Record<string, unknown> = {}
          chain.select = vi.fn(() => chain)
          chain.eq = vi.fn(() => chain)
          chain.gt = vi.fn(() => chain)
          chain.in = vi.fn(() => chain)
          chain.order = vi.fn(() => chain)
          chain.range = vi.fn(() => chain)
          chain.then = (resolve: (v: unknown) => void) =>
            resolve({ data: opts.accumulatedCredits ?? [], error: null })
          return chain
        }
        const chain: Record<string, unknown> = {}
        chain.select = vi.fn(() => chain)
        chain.eq = vi.fn(() => chain)
        chain.maybeSingle = vi.fn(async () => ({ data: asset, error: null }))
        chain.update = vi.fn((payload: Record<string, unknown>) => {
          captured.update = payload
          return chain
        })
        chain.single = vi.fn(async () => ({
          data: { ...asset, ...(captured.update ?? {}) },
          error: null,
        }))
        return chain
      }),
    }
    return { supabase, captured }
  }

  it('corrects acquisition_date when not disposed and no depreciation is posted', async () => {
    const { supabase } = mockForUpdate(makeAssetRow(), { postedCount: 0 })
    const result = await updateAsset(asSupabase(supabase), 'co', 'asset-1', {
      acquisition_date: '2025-08-15',
    })
    expect(result.acquisition_date).toBe('2025-08-15')
  })

  it('blocks an acquisition_date correction once depreciation is posted', async () => {
    const { supabase } = mockForUpdate(makeAssetRow(), { postedCount: 2 })
    await expect(
      updateAsset(asSupabase(supabase), 'co', 'asset-1', { acquisition_date: '2025-08-15' }),
    ).rejects.toBeInstanceOf(AssetCorrectionBlockedError)
  })

  it('blocks an acquisition_cost correction on a disposed asset', async () => {
    const { supabase } = mockForUpdate(
      makeAssetRow({ disposed_at: '2026-01-01', disposed_proceeds: 1000 }),
    )
    await expect(
      updateAsset(asSupabase(supabase), 'co', 'asset-1', { acquisition_cost: 5000 }),
    ).rejects.toThrow(/disposed/i)
  })

  it('allows a name-only edit even when depreciation is posted', async () => {
    // A name-only patch touches no acquisition-basis field, so the guard never
    // runs and the edit succeeds regardless of depreciation state.
    const { supabase } = mockForUpdate(makeAssetRow(), { postedCount: 5 })
    const result = await updateAsset(asSupabase(supabase), 'co', 'asset-1', {
      name: 'reMarkable Paper Pro 2',
    })
    expect(result.name).toBe('reMarkable Paper Pro 2')
  })

  it('realigns the BAS triple to the new category defaults on a category correction', async () => {
    const { supabase, captured } = mockForUpdate(makeAssetRow(), { postedCount: 0 })
    await updateAsset(asSupabase(supabase), 'co', 'asset-1', { category: 'equipment' })
    // computer (1250/1259/7833) → equipment defaults (1220/1229/7832)
    expect(captured.update).toMatchObject({
      category: 'equipment',
      bas_asset_account: '1220',
      bas_accumulated_account: '1229',
      bas_expense_account: '7832',
    })
  })

  // A K2 aktiebolag that bought a software licence and first filed it under
  // "Inventarier" must be able to recategorize it to "Immateriell tillgång":
  // K2 forbids only EGENUPPARBETADE intangibles, and an acquired one is
  // lawful on 1090/1099. Landing it on 1010/1019 would be the Ej K2 pair and
  // the API gate would reject the whole edit.
  it('realigns a category correction to immaterial onto 1090/1099 for a K2 company', async () => {
    const { supabase, captured } = mockForUpdate(
      makeAssetRow({
        category: 'equipment',
        bas_asset_account: '1220',
        bas_accumulated_account: '1229',
        bas_expense_account: '7832',
      }),
      { postedCount: 0, accountingFramework: 'k2' },
    )
    await updateAsset(asSupabase(supabase), 'co', 'asset-1', { category: 'immaterial' })
    expect(captured.update).toMatchObject({
      category: 'immaterial',
      bas_asset_account: '1090',
      bas_accumulated_account: '1099',
      bas_expense_account: '7810',
    })
  })

  it('realigns a category correction to immaterial onto 1090/1099 for a K3 company too', async () => {
    const { supabase, captured } = mockForUpdate(
      makeAssetRow({
        category: 'equipment',
        bas_asset_account: '1220',
        bas_accumulated_account: '1229',
        bas_expense_account: '7832',
      }),
      { postedCount: 0, accountingFramework: 'k3' },
    )
    await updateAsset(asSupabase(supabase), 'co', 'asset-1', { category: 'immaterial' })
    expect(captured.update).toMatchObject({
      category: 'immaterial',
      bas_asset_account: '1090',
      bas_accumulated_account: '1099',
      bas_expense_account: '7810',
    })
  })

  it('keeps an explicit account override on a recategorization to immaterial', async () => {
    // Explicit accounts suppress the realign entirely (unchanged semantics):
    // a K3 company on the aktiveringsmodell deliberately picking 1010/1019
    // still gets them.
    const { supabase, captured } = mockForUpdate(
      makeAssetRow({
        category: 'equipment',
        bas_asset_account: '1220',
        bas_accumulated_account: '1229',
        bas_expense_account: '7832',
      }),
      { postedCount: 0, accountingFramework: 'k3', developmentModel: 'capitalise' },
    )
    await updateAsset(asSupabase(supabase), 'co', 'asset-1', {
      category: 'immaterial',
      bas_asset_account: '1010',
      bas_accumulated_account: '1019',
      bas_expense_account: '7810',
    })
    expect(captured.update).toMatchObject({
      bas_asset_account: '1010',
      bas_accumulated_account: '1019',
      // Moving onto 101x is capitalising own development: the fund follows it.
      own_development: true,
    })
  })

  it('refuses moving the accumulated account onto the asset account with a registered code', async () => {
    const { supabase, captured } = mockForUpdate(
      makeAssetRow({ category: 'equipment', bas_asset_account: '1220', bas_accumulated_account: '1229', bas_expense_account: '7832' }),
      { postedCount: 0 },
    )
    await expect(
      updateAsset(asSupabase(supabase), 'co', 'asset-1', { bas_accumulated_account: '1220' }),
    ).rejects.toBeInstanceOf(AssetAccountsNotDistinctError)
    expect(captured.update).toBeNull()
  })

  it('ends own development when the asset leaves 101x, and leaves it alone otherwise', async () => {
    const off = mockForUpdate(
      makeAssetRow({ category: 'immaterial', bas_asset_account: '1010', bas_accumulated_account: '1019', bas_expense_account: '7810', own_development: true }),
      { postedCount: 0, accountingFramework: 'k3' },
    )
    await updateAsset(asSupabase(off.supabase), 'co', 'asset-1', {
      bas_asset_account: '1090',
      bas_accumulated_account: '1099',
    })
    expect(off.captured.update).toMatchObject({ bas_asset_account: '1090', own_development: false })

    const rename = mockForUpdate(makeAssetRow(), { postedCount: 0 })
    await updateAsset(asSupabase(rename.supabase), 'co', 'asset-1', { name: 'reMarkable Paper Pro 2' })
    expect(rename.captured.update).not.toHaveProperty('own_development')
  })

  it('refuses moving onto an own-development account before the aktiveringsmodell is chosen', async () => {
    const { supabase } = mockForUpdate(
      makeAssetRow({ category: 'equipment', bas_asset_account: '1220', bas_accumulated_account: '1229', bas_expense_account: '7832' }),
      { postedCount: 0, accountingFramework: 'k3' },
    )
    await expect(
      updateAsset(asSupabase(supabase), 'co', 'asset-1', {
        category: 'immaterial',
        bas_asset_account: '1010',
        bas_accumulated_account: '1019',
        bas_expense_account: '7810',
      }),
    ).rejects.toMatchObject({ code: 'OWN_DEVELOPMENT_NOT_CAPITALISED', reason: 'model' })
  })

  it('corrects the basis when the 12x9 account carries credits the engine did not post (crm#1511)', async () => {
    // A migrated asset: its accumulated account holds the previous system's
    // avskrivningar and a hand-booked rättelse, no engine depreciation. The
    // cost and the opening amount are corrected together, as the rättelse
    // left them; the guard reads no ledger.
    const { supabase, captured } = mockForUpdate(
      makeAssetRow({
        category: 'machinery',
        acquisition_date: '2025-04-01',
        acquisition_cost: 100000,
        useful_life_months: 60,
        bas_asset_account: '1210',
        bas_accumulated_account: '1219',
        bas_expense_account: '7831',
        opening_accumulated_depreciation: 30000,
        opening_depreciation_date: '2026-06-30',
      }),
      {
        postedCount: 0,
        accumulatedCredits: [{ journal_entry_id: 'imported-g1' }, { journal_entry_id: 'manual-rattelse' }],
      },
    )
    const result = await updateAsset(asSupabase(supabase), 'co', 'asset-1', {
      acquisition_cost: 120000,
      opening_accumulated_depreciation: 34000,
      opening_depreciation_date: '2026-08-31',
    })
    expect(result.acquisition_cost).toBe(120000)
    expect(captured.update).toMatchObject({
      acquisition_cost: 120000,
      opening_accumulated_depreciation: 34000,
      opening_depreciation_date: '2026-08-31',
    })
    const tables = supabase.from.mock.calls.map(([table]) => table)
    expect(tables).not.toContain('journal_entry_lines')
    expect(tables).not.toContain('journal_entries')
  })

  it('blocks the same correction once the engine has posted a depreciation of the asset', async () => {
    // The one predicate get_asset reports as has_posted_depreciation.
    const { supabase } = mockForUpdate(makeAssetRow(), { postedCount: 1 })
    await expect(
      updateAsset(asSupabase(supabase), 'co', 'asset-1', { acquisition_cost: 9000 }),
    ).rejects.toMatchObject({ code: 'ASSET_CORRECTION_BLOCKED', reason: 'depreciation_posted' })
  })
})

describe('createAsset: framework-aware immaterial defaults', () => {
  function mockForCreate(
    opts: {
      accountingFramework?: AccountingFramework | null
      developmentModel?: 'expense' | 'capitalise' | null
      companyError?: string
    } = {},
  ) {
    const captured: { insert: Record<string, unknown> | null; companyReads: number } = {
      insert: null,
      companyReads: 0,
    }
    frameworkOnDateMock.mockResolvedValue(opts.accountingFramework === 'k3' ? 'k3' : 'k2')
    const supabase = {
      from: vi.fn((table: string) => {
        const chain: Record<string, unknown> = {}
        if (table === 'companies') {
          captured.companyReads += 1
          chain.select = vi.fn(() => chain)
          chain.eq = vi.fn(() => chain)
          chain.single = vi.fn(async () =>
            opts.companyError
              ? { data: null, error: { message: opts.companyError } }
              : {
                  data: {
                    accounting_framework: opts.accountingFramework ?? null,
                    development_expenditure_model: opts.developmentModel ?? null,
                  },
                  error: null,
                },
          )
          return chain
        }
        chain.insert = vi.fn((payload: Record<string, unknown>) => {
          captured.insert = payload
          return chain
        })
        chain.select = vi.fn(() => chain)
        chain.single = vi.fn(async () => ({
          data: { id: 'asset-new', ...(captured.insert ?? {}) },
          error: null,
        }))
        return chain
      }),
    }
    return { supabase, captured }
  }

  const asSupabase = (s: unknown) => s as Parameters<typeof createAsset>[0]

  const baseInput = {
    name: 'Programvarulicens',
    category: 'immaterial' as const,
    acquisition_date: '2025-03-01',
    acquisition_cost: 60_000,
    useful_life_months: 60,
  }

  it('leaves the acquisition type out of the insert for a purchase and writes any other', async () => {
    // A purchase is the column's default: an ordinary create does not name
    // the column, so it works before the column's migration has run.
    const plain = mockForCreate({ accountingFramework: 'k2' })
    await createAsset(asSupabase(plain.supabase), 'co', 'user-1', baseInput)
    expect(plain.captured.insert).not.toHaveProperty('acquisition_type')
    const stated = mockForCreate({ accountingFramework: 'k2' })
    await createAsset(asSupabase(stated.supabase), 'co', 'user-1', { ...baseInput, acquisition_type: 'purchase' })
    expect(stated.captured.insert).not.toHaveProperty('acquisition_type')
    const merged = mockForCreate({ accountingFramework: 'k2' })
    await createAsset(asSupabase(merged.supabase), 'co', 'user-1', { ...baseInput, acquisition_type: 'merger' })
    expect(merged.captured.insert).toMatchObject({ acquisition_type: 'merger' })
  })

  it('refuses an account chosen for the cost that is the default of its accumulated depreciation', async () => {
    // Only the cost account was chosen: the accumulated account is the
    // category default, and the stored row would carry both on one account.
    const equipment = mockForCreate({ accountingFramework: 'k2' })
    await expect(
      createAsset(asSupabase(equipment.supabase), 'co', 'user-1', {
        ...baseInput,
        category: 'equipment',
        bas_asset_account: '1229',
      }),
    ).rejects.toBeInstanceOf(AssetAccountsNotDistinctError)
    expect(equipment.captured.insert).toBeNull()

    const immaterial = mockForCreate({ accountingFramework: 'k2' })
    await expect(
      createAsset(asSupabase(immaterial.supabase), 'co', 'user-1', { ...baseInput, bas_asset_account: '1099' }),
    ).rejects.toBeInstanceOf(AssetAccountsNotDistinctError)
    expect(immaterial.captured.insert).toBeNull()

    const apart = mockForCreate({ accountingFramework: 'k2' })
    await createAsset(asSupabase(apart.supabase), 'co', 'user-1', {
      ...baseInput,
      category: 'equipment',
      bas_asset_account: '1230',
      bas_accumulated_account: '1239',
      bas_expense_account: '7833',
    })
    expect(apart.captured.insert).toMatchObject({
      bas_asset_account: '1230',
      bas_accumulated_account: '1239',
      bas_expense_account: '7833',
    })
  })

  it('books a K2 company immaterial asset on the acquired pair 1090/1099', async () => {
    const { supabase, captured } = mockForCreate({ accountingFramework: 'k2' })
    await createAsset(asSupabase(supabase), 'co', 'user-1', baseInput)
    expect(captured.insert).toMatchObject({
      bas_asset_account: '1090',
      bas_accumulated_account: '1099',
      bas_expense_account: '7810',
    })
  })

  it('books a K3 company\'s purchased intangible on the acquired pair, its own development on 1010/1019', async () => {
    const purchased = mockForCreate({ accountingFramework: 'k3' })
    await createAsset(asSupabase(purchased.supabase), 'co', 'user-1', baseInput)
    expect(purchased.captured.insert).toMatchObject({ bas_asset_account: '1090', bas_accumulated_account: '1099' })

    const own = mockForCreate({ accountingFramework: 'k3', developmentModel: 'capitalise' })
    await createAsset(asSupabase(own.supabase), 'co', 'user-1', { ...baseInput, internally_generated: true })
    expect(own.captured.insert).toMatchObject({ bas_asset_account: '1010', bas_accumulated_account: '1019' })
  })

  // F1: the fond för utvecklingsutgifter follows own_development, not the
  // account, so the row says which it is.
  it('marks own development on the row, and nothing else', async () => {
    const purchased = mockForCreate({ accountingFramework: 'k3' })
    await createAsset(asSupabase(purchased.supabase), 'co', 'user-1', baseInput)
    expect(purchased.captured.insert).toMatchObject({ own_development: false })

    const own = mockForCreate({ accountingFramework: 'k3', developmentModel: 'capitalise' })
    await createAsset(asSupabase(own.supabase), 'co', 'user-1', { ...baseInput, internally_generated: true })
    expect(own.captured.insert).toMatchObject({ own_development: true })

    const explicit = mockForCreate({ accountingFramework: 'k3', developmentModel: 'capitalise' })
    await createAsset(asSupabase(explicit.supabase), 'co', 'user-1', {
      ...baseInput,
      bas_asset_account: '1012',
      bas_accumulated_account: '1019',
    })
    expect(explicit.captured.insert).toMatchObject({ own_development: true })
  })

  // B1/F1: a company that elected K3 for its next year still has a K2
  // current year. Own development acquired in it may not be capitalised.
  it('judges own development by the year the asset is acquired in, not the company\'s latest framework', async () => {
    const own = mockForCreate({ accountingFramework: 'k3', developmentModel: 'capitalise' })
    frameworkOnDateMock.mockResolvedValue('k2')
    await expect(
      createAsset(asSupabase(own.supabase), 'co', 'user-1', { ...baseInput, internally_generated: true }),
    ).rejects.toMatchObject({ code: 'OWN_DEVELOPMENT_NOT_CAPITALISED', reason: 'k2' })
    expect(frameworkOnDateMock).toHaveBeenCalledWith(expect.anything(), 'co', baseInput.acquisition_date)
    expect(own.captured.insert).toBeNull()
  })

  it('refuses own development under K2 and before the aktiveringsmodell is chosen (K3 18.7)', async () => {
    const k2 = mockForCreate({ accountingFramework: 'k2' })
    await expect(
      createAsset(asSupabase(k2.supabase), 'co', 'user-1', { ...baseInput, internally_generated: true }),
    ).rejects.toMatchObject({ code: 'OWN_DEVELOPMENT_NOT_CAPITALISED', reason: 'k2' })
    const unchosen = mockForCreate({ accountingFramework: 'k3', developmentModel: 'expense' })
    await expect(
      createAsset(asSupabase(unchosen.supabase), 'co', 'user-1', { ...baseInput, internally_generated: true }),
    ).rejects.toMatchObject({ code: 'OWN_DEVELOPMENT_NOT_CAPITALISED', reason: 'model' })
    expect(unchosen.captured.insert).toBeNull()
  })

  it('still honours an explicit account override', async () => {
    const { supabase, captured } = mockForCreate({ accountingFramework: 'k2' })
    await createAsset(asSupabase(supabase), 'co', 'user-1', {
      ...baseInput,
      bas_asset_account: '1030',
      bas_accumulated_account: '1039',
    })
    expect(captured.insert).toMatchObject({
      bas_asset_account: '1030',
      bas_accumulated_account: '1039',
    })
  })

  it('does not read the company for a tangible category', async () => {
    const { supabase, captured } = mockForCreate({ accountingFramework: 'k2' })
    await createAsset(asSupabase(supabase), 'co', 'user-1', {
      ...baseInput,
      name: 'MacBook Pro',
      category: 'computer',
    })
    expect(captured.companyReads).toBe(0)
    expect(captured.insert).toMatchObject({
      bas_asset_account: '1224',
      bas_accumulated_account: '1229',
    })
  })

  it('throws instead of guessing a framework when the company read fails', async () => {
    const { supabase, captured } = mockForCreate({ companyError: 'connection reset' })
    await expect(
      createAsset(asSupabase(supabase), 'co', 'user-1', { ...baseInput, internally_generated: true }),
    ).rejects.toThrow(/accounting framework/i)
    expect(captured.insert).toBeNull()
  })
})


