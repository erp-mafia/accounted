/**
 * K3 framework integration test for the dispositions builder.
 *
 * Since 2026-08-05 (product decision, K3 29.37) the builder books NO
 * uppskjuten skatt on obeskattade reserver: in juridisk person the reserves
 * stay at gross and the 79.4/20.6 split belongs to koncernredovisning.
 * These tests pin that the proposal chain is framework-independent and that
 * no uppskjuten_skatt proposal ever appears, alongside the disposition math
 * that remains (periodiseringsfond, overavskrivningar, bolagsskatt).
 *
 * Since 2026-10-26 (K3 plan phase 2) a K3 year may carry deferred tax on
 * real temporary differences and a recognised loss (K3 29.19), under its own
 * kind uppskjuten_skatt_kap29: never on the reserves, and nothing at all
 * until the user has stated a difference or recognised a loss.
 *
 * Mocks readYearResult directly so the test can drive numeric
 * inputs without touching the database.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/bokslut/tax-provision/result-before-tax', () => ({
  readYearResult: vi.fn(),
}))

// Partial: the KPI rows and the year-end exclusion use the module's real
// helpers (buildTrialBalanceRows).
vi.mock('@/lib/reports/trial-balance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/trial-balance')>()),
  generateTrialBalance: vi.fn(),
}))

vi.mock('@/lib/bokslut/reserves/overavskrivningar-calculator', () => ({
  calculateOveravskrivningar: vi.fn(),
}))

// The balansdag revaluation the close will post, while it is pending: none
// unless a test plants one.
vi.mock('@/lib/bookkeeping/currency-revaluation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/currency-revaluation')>()),
  pendingBalansdagRevaluation: vi.fn(),
}))

import { buildDispositionsProposal } from '../dispositions-proposal-builder'
import { deferredTaxClosingRateWarning, deferredTaxWithoutTaxPlanWarning } from '../tax-provision/deferred-tax-service'
import { pendingBalansdagRevaluation } from '@/lib/bookkeeping/currency-revaluation'
import { readYearResult } from '@/lib/bokslut/tax-provision/result-before-tax'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { calculateOveravskrivningar } from '@/lib/bokslut/reserves/overavskrivningar-calculator'

interface ChainableMock {
  from: ReturnType<typeof vi.fn>
}

function makeSupabase(opts: {
  entityType: 'aktiebolag' | 'enskild_firma'
  accountingFramework: 'k2' | 'k3' | null
  periodEnd?: string
  /** Existing periodiseringsfond rows the builder queries. */
  periodiseringsfondRows?: Array<{ account_number: string; cohort_year: number; balance: number; must_return_this_year: boolean }>
  /** The K3 deferred tax inputs of the year. */
  deferredTaxAssessment?: { loss_recognised: boolean; loss_reason: string | null; manual_items: unknown[] }
  /** The register (listAssets); none unless planted. */
  assets?: unknown[]
  /** The company lock date (company_settings.bookkeeping_locked_through). */
  lockedThrough?: string
}): ChainableMock {
  const periodEnd = opts.periodEnd ?? '2026-12-31'
  // The builder makes several .from(...) queries. We respond per-table.
  const from = vi.fn((table: string) => {
    if (table === 'fiscal_periods') {
      return {
        select: () => ({
          eq: () => ({
            // The company's years, as the tax plan's reach reads them: this one, open.
            then: (resolve: (v: unknown) => void) =>
              resolve({
                data: [{ period_end: periodEnd, is_closed: false, locked_at: null, closing_entry_id: null }],
                error: null,
              }),
            eq: () => ({
              // The builder's own period read.
              single: () =>
                Promise.resolve({
                  data: {
                    id: 'fp1',
                    name: '2026',
                    period_start: '2026-01-01',
                    period_end: periodEnd,
                  },
                  error: null,
                }),
              // The deferred tax step reads the year's period the same way.
              maybeSingle: () =>
                Promise.resolve({
                  data: { id: 'fp1', period_start: '2026-01-01', period_end: periodEnd, closing_entry_id: null },
                  error: null,
                }),
            }),
          }),
        }),
      }
    }
    if (table === 'company_settings') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({
                data: { entity_type: opts.entityType, bookkeeping_locked_through: opts.lockedThrough ?? null },
                error: null,
              }),
          }),
        }),
      }
    }
    if (table === 'companies') {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({
                data: { accounting_framework: opts.accountingFramework },
                error: null,
              }),
          }),
        }),
      }
    }
    if (table === 'assets' && opts.assets) {
      // listAssets: select().eq().order().order().range(), awaited.
      const result = { data: opts.assets, error: null }
      const handler: ProxyHandler<object> = {
        get(_t, prop) {
          if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(result)
          return () => new Proxy({}, handler)
        },
      }
      return new Proxy({}, handler)
    }
    if (table === 'deferred_tax_assessments') {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: () => Promise.resolve({ data: opts.deferredTaxAssessment ?? null, error: null }),
      }
      return chain
    }
    if (table === 'journal_entry_lines') {
      // Used by calculateSarskildLoneskatt: an empty SLP result unless the
      // test supplies rows. The periodiseringsfonder are read from the
      // generateTrialBalance mock (listExistingPeriodiseringsfonder).
      const rows = opts.periodiseringsfondRows
        ? opts.periodiseringsfondRows.flatMap((f) => [
            {
              account_number: f.account_number,
              credit_amount: f.balance,
              debit_amount: 0,
              entry_date: `${f.cohort_year}-12-31`,
              journal_entries: { entry_date: `${f.cohort_year}-12-31`, status: 'posted' },
            },
          ])
        : []
      return {
        select: () => {
          // Make the chainable builder resolve to { data: rows, error: null }
          const result: { data: typeof rows; error: null } = { data: rows, error: null }
          const handler: ProxyHandler<object> = {
            get(_t, prop) {
              if (prop === 'then') {
                return (resolve: (v: unknown) => void) => resolve(result)
              }
              return () => new Proxy({}, handler)
            },
          }
          return new Proxy({}, handler)
        },
      }
    }
    // Catch-all chainable that resolves to empty.
    const handler: ProxyHandler<object> = {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void) =>
            resolve({ data: null, error: null })
        }
        return () => new Proxy({}, handler)
      },
    }
    return new Proxy({}, handler)
  })
  return { from } as ChainableMock
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(calculateOveravskrivningar).mockResolvedValue({
    status: 'not_applicable',
    proposal: null,
    warning: null,
    currentReserve: 0,
    currentPeriodChange: 0,
    targetReserve: 0,
    maximumSignedChange: 0,
  })
  vi.mocked(pendingBalansdagRevaluation).mockResolvedValue(null)
  // Zero result so the builder doesn't propose a new avsättning: keeps the
  // 21xx balance stable at the trial-balance value, which makes the latent
  // tax math testable in isolation.
  vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 0, beforeTax: 0 })
  vi.mocked(generateTrialBalance).mockResolvedValue({
    rows: [
      // 100 000 in periodiseringsfond → 20 600 latent tax target.
      {
        account_number: '2125',
        account_name: 'Periodiseringsfond 2025',
        account_class: 2,
        closing_credit: 100_000,
        closing_debit: 0,
        opening_credit: 0,
        opening_debit: 0,
        period_credit: 100_000,
        period_debit: 0,
      },
      // No existing 2240 balance.
    ],
    totalDebit: 0,
    totalCredit: 100_000,
    isBalanced: false,
  } as unknown as Awaited<ReturnType<typeof generateTrialBalance>>)
})

describe('buildDispositionsProposal: K3 framework', () => {
  it('never proposes uppskjuten skatt on obeskattade reserver, K3 included (K3 29.37)', async () => {
    const supabase = makeSupabase({ entityType: 'aktiebolag', accountingFramework: 'k3' })
    const result = await buildDispositionsProposal(
      supabase as unknown as Parameters<typeof buildDispositionsProposal>[0],
      'co',
      'fp1',
    )
    expect(result.entityType).toBe('aktiebolag')
    // In juridisk person obeskattade reserver stay at gross: no 8940/2240
    // proposal exists, and no proposal line may touch those accounts.
    expect(result.proposals.map((p) => p.kind)).not.toContain('uppskjuten_skatt')
    const touched = result.proposals.flatMap((p) => p.lines.map((l) => l.account_number))
    expect(touched).not.toContain('8940')
    expect(touched).not.toContain('2240')
  })

  it('computes bolagsskatt on the result AFTER the periodiseringsfond avsättning', async () => {
    // Regression (customer report): the preview computed bolagsskatt on the
    // pre-disposition net result, ignoring the avsättning it proposes in the
    // same snapshot: so the previewed/agent-facing tax was too high and
    // diverged from ÅR/INK2. With a 1,000,000 result and no existing fonder:
    //   avsättning   = 25 % × 1,000,000          = 250,000
    //   skattem. res = 1,000,000 − 250,000        = 750,000
    //   bolagsskatt  = 20.6 % × 750,000           = 154,500  (NOT 206,000)
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 1_000_000, beforeTax: 1_000_000 })

    const supabase = makeSupabase({ entityType: 'aktiebolag', accountingFramework: 'k2' })
    const result = await buildDispositionsProposal(
      supabase as unknown as Parameters<typeof buildDispositionsProposal>[0],
      'co',
      'fp1',
    )

    const avsattning = result.proposals.find((p) => p.kind === 'periodiseringsfond_avsattning')
    const bolagsskatt = result.proposals.find((p) => p.kind === 'bolagsskatt')
    expect(avsattning?.amount).toBe(250_000)
    expect(bolagsskatt?.amount).toBe(154_500)
  })

  it('includes excess depreciation in the periodiseringsfond and tax bases', async () => {
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: 1_000_000, beforeTax: 1_000_000 })
    vi.mocked(calculateOveravskrivningar).mockResolvedValue({
      status: 'ready',
      proposal: {
        kind: 'overavskrivningar',
        label: 'Överavskrivningar',
        description: 'Skillnad mellan bokförd och skattemässig avskrivning.',
        amount: 100_000,
        signedAmount: 100_000,
        lines: [
          { account_number: '8853', debit_amount: 100_000, credit_amount: 0 },
          { account_number: '2153', debit_amount: 0, credit_amount: 100_000 },
        ],
        warnings: [],
      },
      warning: null,
      currentReserve: 0,
      currentPeriodChange: 0,
      targetReserve: 100_000,
      maximumSignedChange: 100_000,
    })

    const supabase = makeSupabase({ entityType: 'aktiebolag', accountingFramework: 'k2' })
    const result = await buildDispositionsProposal(
      supabase as unknown as Parameters<typeof buildDispositionsProposal>[0],
      'co',
      'fp1',
    )

    const avsattning = result.proposals.find((p) => p.kind === 'periodiseringsfond_avsattning')
    const bolagsskatt = result.proposals.find((p) => p.kind === 'bolagsskatt')
    expect(avsattning?.amount).toBe(225_000)
    expect(bolagsskatt?.amount).toBe(139_050)
  })

  it('proposes K3 deferred tax on a recognised loss only, on 8940/1370, never on the reserves', async () => {
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: -100_000, beforeTax: -100_000 })
    const supabase = makeSupabase({
      entityType: 'aktiebolag',
      accountingFramework: 'k3',
      deferredTaxAssessment: { loss_recognised: true, loss_reason: 'Ny storkund från januari.', manual_items: [] },
    })
    const result = await buildDispositionsProposal(
      supabase as unknown as Parameters<typeof buildDispositionsProposal>[0],
      'co',
      'fp1',
    )
    const deferred = result.proposals.find((p) => p.kind === 'uppskjuten_skatt_kap29')
    expect(deferred?.amount).toBe(20_600)
    expect(deferred?.lines.map((l) => l.account_number).sort()).toEqual(['1370', '8940'])
    expect(result.deferredTax?.items.map((item) => item.kind)).toEqual(['loss_carryforward'])
  })

  // The posting refuses while the close lacks a closing rate
  // (requireClosingRatesForDeferredTax); the proposal says so first.
  it('warns that the deferred tax leaves out a currency the close cannot revalue yet, naming it and the balansdag', async () => {
    vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: -100_000, beforeTax: -100_000 })
    const lacksEur = {
      netEffect: 0,
      missingClosingRates: [{ currency: 'EUR', date: '2026-12-31' }],
    } as unknown as Awaited<ReturnType<typeof pendingBalansdagRevaluation>>
    vi.mocked(pendingBalansdagRevaluation).mockResolvedValue(lacksEur)
    const k3 = makeSupabase({
      entityType: 'aktiebolag',
      accountingFramework: 'k3',
      deferredTaxAssessment: { loss_recognised: true, loss_reason: 'Ny storkund från januari.', manual_items: [] },
    })
    const result = await buildDispositionsProposal(k3 as unknown as Parameters<typeof buildDispositionsProposal>[0], 'co', 'fp1')
    expect(result.warnings).toContain(deferredTaxClosingRateWarning([{ currency: 'EUR', date: '2026-12-31' }]))
    expect((result.warnings ?? []).find((text) => text.includes('EUR per 2026-12-31'))).toBe(
      'Ingen valutakurs från Riksbanken finns för EUR per 2026-12-31, så den uppskjutna skatten i förslaget räknas utan omräkningen av poster i EUR (K3 30.3). Den kan bokföras först när kursen är publicerad.',
    )
    // Not a block: the proposal is still shown.
    expect(result.proposals.find((p) => p.kind === 'uppskjuten_skatt_kap29')?.amount).toBe(20_600)

    // A K2 year reads no revaluation and says nothing of it.
    vi.mocked(pendingBalansdagRevaluation).mockClear()
    const k2 = makeSupabase({ entityType: 'aktiebolag', accountingFramework: 'k2' })
    const k2Result = await buildDispositionsProposal(k2 as unknown as Parameters<typeof buildDispositionsProposal>[0], 'co', 'fp1')
    expect(pendingBalansdagRevaluation).not.toHaveBeenCalled()
    expect((k2Result.warnings ?? []).some((text) => text.includes('valutakurs'))).toBe(false)
  })

  // A building with no tax plan stated is left out of the deferred tax (its
  // tax value is unknown, K3 29.15 and 29.17, so its temporary difference
  // is, 29.14), so the year-end says so before anything is booked, while a
  // plan stated now still reaches the year.
  it('warns that real property without a tax plan is left out of the deferred tax, while a plan can still reach the year', async () => {
    const lagerhuset = {
      id: 'b-1',
      name: 'Lagerhuset',
      category: 'building',
      acquisition_date: '2020-01-01',
      acquisition_cost: 1_000_000,
      disposed_at: null,
      components: [],
      value_adjustments: [],
      k3_components: null,
      tax_depreciation_rate: null,
      tax_depreciation_from: null,
      tax_primary_allowance: false,
      tax_plan_applies_from: null,
    }
    const open = await buildDispositionsProposal(
      makeSupabase({ entityType: 'aktiebolag', accountingFramework: 'k3', assets: [lagerhuset] }) as unknown as Parameters<
        typeof buildDispositionsProposal
      >[0],
      'co',
      'fp1',
    )
    expect(open.deferredTax?.withoutTaxPlan).toEqual(['Lagerhuset'])
    expect(open.warnings).toContain(deferredTaxWithoutTaxPlanWarning(['Lagerhuset']))
    const warning = (open.warnings ?? []).find((text) => text.includes('Lagerhuset'))
    expect(warning).toMatch(/okänt \(K3 29\.15 och 29\.17\), och med det den temporära skillnaden \(29\.14\)/)
    expect(warning).toMatch(/under Anläggningstillgångar innan dispositionerna bokförs/)
    // Behind the company lock date a plan stated now reaches only a later
    // year: the year keeps its declaration, and nothing waits on a plan.
    const locked = await buildDispositionsProposal(
      makeSupabase({
        entityType: 'aktiebolag',
        accountingFramework: 'k3',
        assets: [lagerhuset],
        lockedThrough: '2026-12-31',
      }) as unknown as Parameters<typeof buildDispositionsProposal>[0],
      'co',
      'fp1',
    )
    expect(locked.deferredTax?.withoutTaxPlan).toEqual([])
    expect((locked.warnings ?? []).some((text) => text.includes('Lagerhuset'))).toBe(false)
  })

  it('does NOT add an uppskjuten_skatt proposal for K2 aktiebolag', async () => {
    const supabase = makeSupabase({ entityType: 'aktiebolag', accountingFramework: 'k2' })
    const result = await buildDispositionsProposal(
      supabase as unknown as Parameters<typeof buildDispositionsProposal>[0],
      'co',
      'fp1',
    )
    expect(result.entityType).toBe('aktiebolag')
    expect(result.proposals.map((p) => p.kind)).not.toContain('uppskjuten_skatt')
  })

  it('defaults to K2 when accounting_framework is null on the company row', async () => {
    const supabase = makeSupabase({ entityType: 'aktiebolag', accountingFramework: null })
    const result = await buildDispositionsProposal(
      supabase as unknown as Parameters<typeof buildDispositionsProposal>[0],
      'co',
      'fp1',
    )
    expect(result.proposals.map((p) => p.kind)).not.toContain('uppskjuten_skatt')
  })

  it('does NOT add an uppskjuten_skatt proposal for enskild firma even if mislabelled K3', async () => {
    // EF should never carry K3 (validation rejects it on the API side), but if
    // somehow set the EF branch returns early with an empty proposal list.
    const supabase = makeSupabase({ entityType: 'enskild_firma', accountingFramework: 'k3' })
    const result = await buildDispositionsProposal(
      supabase as unknown as Parameters<typeof buildDispositionsProposal>[0],
      'co',
      'fp1',
    )
    expect(result.entityType).toBe('enskild_firma')
    expect(result.proposals).toEqual([])
  })

})
