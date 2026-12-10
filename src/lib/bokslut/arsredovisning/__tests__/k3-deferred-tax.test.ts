import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { emptyAnnualReportProfile } from '../compliance-types'
import { evaluateAnnualReportEligibility } from '../eligibility'
import { deferredTaxOnBalanceSheet, loadK3DeferredTaxState } from '../k3-deferred-tax'
import type { Asset } from '@/types'

// The underskott the ledger closes at (the bolagsskatt computation): read
// only when the year's inputs recognise the loss.
const mockClosingDeficit = vi.hoisted(() => vi.fn())
vi.mock('@/lib/bokslut/dispositions-proposal-builder', () => ({ closingDeficitOnLedger: mockClosingDeficit }))

// The report build hands the trial balance over: nothing here reads one.
const mockTrialBalance = vi.hoisted(() => vi.fn())
vi.mock('@/lib/reports/trial-balance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/trial-balance')>()),
  generateTrialBalance: mockTrialBalance,
}))

const METRICS = {
  current: { employees: 2, balance_sheet_total: 1_000_000, net_revenue: 2_000_000 },
  previous: { employees: 2, balance_sheet_total: 900_000, net_revenue: 1_800_000 },
}

/** A mindre private aktiebolag with every K3 question answered but the temporary differences one. */
function k3Profile() {
  return {
    ...emptyAnnualReportProfile('company-1', 'period-1'),
    is_public_limited_company: false,
    is_in_liquidation: false,
    securities_traded_on_regulated_market: false,
    is_parent_company: false,
    has_foreign_branch: false,
    has_crypto_assets: false,
    has_share_based_payments: false,
    has_convertible_debt: false,
    building_revenue_share_pct: 0,
    has_material_deferred_tax: false,
    auditor_report_required: false,
  }
}

const Y2026 = { id: 'fy-2026', period_start: '2026-01-01', period_end: '2026-12-31' }

function tb(account: string, debit: number, credit: number) {
  return { account_number: account, closing_debit: debit, closing_credit: credit }
}

function building(name: string, overrides: Partial<Asset> = {}): Asset {
  return {
    id: name,
    name,
    category: 'building',
    acquisition_date: '2020-01-01',
    acquisition_cost: 1_000_000,
    disposed_at: null,
    components: [],
    value_adjustments: [],
    k3_components: null,
    tax_depreciation_rate: 2,
    tax_depreciation_from: null,
    tax_primary_allowance: false,
    tax_plan_applies_from: null,
    ...overrides,
  } as Asset
}

beforeEach(() => {
  mockClosingDeficit.mockReset()
  mockClosingDeficit.mockResolvedValue(0)
  mockTrialBalance.mockReset()
})

/** The net deferred tax on the balance sheet's own posts (K3 29.19 sista stycket). */
describe('deferredTaxOnBalanceSheet', () => {
  it('nets the skatteskuld against the skattefordran on the K3 posts, to the öre', () => {
    // Both posts' whole BAS ranges count, as the balance sheet shows them.
    expect(
      deferredTaxOnBalanceSheet([tb('2240', 0, 2_543.07), tb('2241', 0, 400), tb('1370', 1_000, 0), tb('1930', 50_000, 0)]),
    ).toBe(1_943.07)
    // A skattefordran is negative; nothing on the posts is zero.
    expect(deferredTaxOnBalanceSheet([tb('1370', 5_150, 0)])).toBe(-5_150)
    expect(deferredTaxOnBalanceSheet([tb('1930', 1_000, 0)])).toBe(0)
  })
})

describe('loadK3DeferredTaxState', () => {
  it("holds the trial balance it is given against the year's own posting, and reads no inputs then", async () => {
    const { supabase, tables } = createTableMockSupabase({
      deferred_tax_items: {
        data: [
          {
            kind: 'building',
            deferred_tax: '41200.00',
            fiscal_period_id: 'fy-2026',
            fiscal_period: { period_end: '2026-12-31' },
            journal_entry: { status: 'posted' },
          },
        ],
      },
      journal_entries: {
        data: [
          {
            id: 'je-1',
            fiscal_period_id: 'fy-2026',
            fiscal_period: { period_end: '2026-12-31' },
            lines: [{ account_number: '8940' }, { account_number: '2240' }],
          },
        ],
      },
      // No year closed, locked or behind a lock date: the year is open.
      fiscal_periods: { data: [] },
    })
    const state = await loadK3DeferredTaxState(supabase as never, 'co-1', Y2026, [tb('2240', 0, 41_200)], [])
    expect(state).toEqual({ balanceSheet: 41_200, basis: 'posted', computed: 41_200, yearOpen: true, withoutTaxPlan: [] })
    // The trial balance and the register come from the report build; a year
    // with its own posting reads neither the inputs nor the underskott.
    expect(tables().sort()).toEqual(['company_settings', 'deferred_tax_items', 'fiscal_periods', 'journal_entries'])
    expect(mockClosingDeficit).not.toHaveBeenCalled()
    expect(mockTrialBalance).not.toHaveBeenCalled()
  })
})

/**
 * The year-end's computation for the balansdag stands behind the balance
 * sheet (K3 29.19, 29.25; a skattefordran re-assessed every balansdag,
 * 29.30): the year's own posting, or else the closing the year's saved
 * inputs give. Neither, with a balance or a yes, is not computed.
 */
describe('the K3 scope checks on the books as they stand', () => {
  const CO = 'co-1'
  const FY2025 = {
    id: 'fy-2025', company_id: CO, period_start: '2025-01-01', period_end: '2025-12-31',
    is_closed: true, locked_at: '2026-03-01T00:00:00Z', closing_entry_id: 'je-close-2025',
  }
  const FY2026 = {
    id: 'fy-2026', company_id: CO, period_start: '2026-01-01', period_end: '2026-12-31',
    is_closed: false, locked_at: null as string | null, closing_entry_id: null as string | null,
  }
  const ENDS: Record<string, string> = { 'fy-2025': '2025-12-31', 'fy-2026': '2026-12-31' }
  // A taxable difference of 50 000 kr at 20,6 %: a skatteskuld of 10 300 kr.
  const GIVES_10_300 = [{ label: 'Pågående arbete', nature: 'asset', carrying_amount: 150_000, tax_value: 100_000 }]

  function books(input: {
    tb: Array<{ account: string; debit?: number; credit?: number }>
    vouchers?: Array<{ year: string; accounts: string[]; source_type?: string }>
    items?: Array<{ year: string; kind: string; deferred_tax: number }>
    inputs?: { loss_recognised?: boolean; loss_reason?: string | null; manual_items?: unknown[] }
    year?: Partial<typeof FY2026>
    lockedThrough?: string | null
  }) {
    const { supabase } = createRowsMockSupabase({
      fiscal_periods: [FY2025, { ...FY2026, ...input.year }],
      company_settings: [{ company_id: CO, bookkeeping_locked_through: input.lockedThrough ?? null }],
      journal_entries: (input.vouchers ?? []).map((voucher, index) => ({
        id: `je-${index}`, company_id: CO, fiscal_period_id: voucher.year, status: 'posted',
        source_type: voucher.source_type ?? 'year_end', fiscal_period: { period_end: ENDS[voucher.year] },
        lines: voucher.accounts.map((account_number) => ({ account_number })),
      })),
      deferred_tax_items: (input.items ?? []).map((item, index) => ({
        id: `item-${index}`, company_id: CO, kind: item.kind, deferred_tax: item.deferred_tax,
        fiscal_period_id: item.year, fiscal_period: { period_end: ENDS[item.year] }, journal_entry: { status: 'posted' },
      })),
      deferred_tax_assessments: input.inputs
        ? [{
            company_id: CO, fiscal_period_id: 'fy-2026', loss_recognised: input.inputs.loss_recognised ?? false,
            loss_reason: input.inputs.loss_reason ?? null, manual_items: input.inputs.manual_items ?? [],
          }]
        : [],
    })
    const tbRows = input.tb.map((row) => tb(row.account, row.debit ?? 0, row.credit ?? 0))
    return { supabase, tbRows }
  }

  async function check(input: Parameters<typeof books>[0], answer: boolean | null, assets: Asset[] = []) {
    const { supabase, tbRows } = books(input)
    const deferredTax = await loadK3DeferredTaxState(supabase as never, CO, FY2026, tbRows, assets)
    expect(mockTrialBalance).not.toHaveBeenCalled()
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k3',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: { ...k3Profile(), has_other_temporary_differences: answer },
      metrics: METRICS,
      k3: { firstYear: 'not_first', temporaryDifferenceHints: [], deferredTax },
    })
    return result.issues
  }

  it('accepts an imported 2240 the year’s saved inputs give to the öre, nothing posted', async () => {
    const issues = await check({ tb: [{ account: '2240', credit: 10_300 }], inputs: { manual_items: GIVES_10_300 } }, true)
    expect(issues).toEqual([])
  })

  it('refuses an imported 2240 with neither a posting nor saved inputs as not computed', async () => {
    const issues = await check({ tb: [{ account: '2240', credit: 10_300 }] }, false)
    expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-NOT-COMPUTED'])
    expect(issues[0].remediation).toMatch(/Uppskjuten skatt i steget Dispositioner/)
  })

  it('refuses last year’s skattefordran when this year’s inputs give none (K3 29.30)', async () => {
    // The underskott was used up this year: the inputs still say recognised,
    // but nothing is left to recognise.
    const issues = await check(
      {
        tb: [{ account: '1370', debit: 20_600 }],
        vouchers: [{ year: 'fy-2025', accounts: ['8940', '1370'] }],
        items: [{ year: 'fy-2025', kind: 'loss_carryforward', deferred_tax: -20_600 }],
        inputs: { loss_recognised: true, loss_reason: 'Vinst i år och i budgeten' },
      },
      true,
    )
    expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-MISMATCH'])
    expect(mockClosingDeficit).toHaveBeenCalledTimes(1)
  })

  it('refuses last year’s skattefordran with no inputs for this year as not computed', async () => {
    const issues = await check(
      {
        tb: [{ account: '1370', debit: 20_600 }],
        vouchers: [{ year: 'fy-2025', accounts: ['8940', '1370'] }],
        items: [{ year: 'fy-2025', kind: 'loss_carryforward', deferred_tax: -20_600 }],
      },
      true,
    )
    expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-NOT-COMPUTED'])
  })

  it('accepts a voucher on 2240 booked by hand that the saved inputs explain', async () => {
    const issues = await check(
      {
        tb: [{ account: '2240', credit: 10_300 }],
        // Booked by hand during the year: not the year-end's posting.
        vouchers: [{ year: 'fy-2026', accounts: ['8940', '2240'], source_type: 'manual' }],
        inputs: { manual_items: GIVES_10_300 },
      },
      false,
    )
    expect(issues).toEqual([])
  })

  it('refuses a yes with nothing booked and no inputs as not computed (K3 29.19 a)', async () => {
    const issues = await check({ tb: [] }, true)
    expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-NOT-COMPUTED'])
    expect(issues[0].severity).toBe('error')
  })

  it('accepts a yes whose saved inputs give nothing: the underskott is not judged usable (K3 29.19 c, 29.29)', async () => {
    const issues = await check({ tb: [], inputs: { loss_recognised: false } }, true)
    expect(issues).toEqual([])
    // The underskott is not read when the inputs do not recognise it.
    expect(mockClosingDeficit).not.toHaveBeenCalled()
  })

  it('refuses a recognised underskott the balance sheet does not carry', async () => {
    mockClosingDeficit.mockResolvedValue(50_000)
    const issues = await check({ tb: [], inputs: { loss_recognised: true, loss_reason: 'Avtal för nästa år' } }, true)
    expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-MISMATCH'])
    expect(issues[0].message).toMatch(/skattefordran 10\s300\skr/)
  })

  it("holds the balance sheet against the year's own posting, also one that closed at zero", async () => {
    const posted = await check(
      {
        tb: [{ account: '2240', credit: 41_200 }],
        vouchers: [{ year: 'fy-2026', accounts: ['8940', '2240'] }],
        items: [{ year: 'fy-2026', kind: 'building', deferred_tax: 41_200 }],
      },
      true,
    )
    expect(posted).toEqual([])
    const postedAway = await check(
      {
        tb: [],
        vouchers: [{ year: 'fy-2025', accounts: ['8940', '1370'] }, { year: 'fy-2026', accounts: ['1370', '8940'] }],
        items: [{ year: 'fy-2025', kind: 'loss_carryforward', deferred_tax: -20_600 }],
      },
      true,
    )
    expect(postedAway).toEqual([])
  })

  it('asks for the year to be reopened when it is closed', async () => {
    const issues = await check(
      { tb: [{ account: '2240', credit: 10_300 }], year: { is_closed: true, closing_entry_id: 'je-close-2026' } },
      false,
    )
    expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-NOT-COMPUTED'])
    expect(issues[0].remediation).toMatch(/Öppna igen/)
  })

  describe('real property without a tax plan (K3 29.14)', () => {
    const lagerhus = building('Lagerhus', { tax_depreciation_rate: null })

    it('refuses it while a plan stated now still reaches the year', async () => {
      const issues = await check({ tb: [] }, false, [lagerhus])
      expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-TAX-PLAN-MISSING'])
    })

    it('names each one held on the balansdag, never mark or one sold before it', async () => {
      // A year with its own posting: the step's computation is not read.
      const { supabase, tbRows } = books({ tb: [], vouchers: [{ year: 'fy-2026', accounts: ['8940', '2240'] }] })
      const state = await loadK3DeferredTaxState(supabase as never, CO, FY2026, tbRows, [
        building('Kontorshus'),
        lagerhus,
        building('Verkstad', { tax_plan_applies_from: '2027-01-01' }),
        building('Tomt', { category: 'land', tax_depreciation_rate: null }),
        building('Sålt hus', { tax_depreciation_rate: null, disposed_at: '2026-03-31' }),
      ])
      expect(state.withoutTaxPlan).toEqual(['Lagerhus', 'Verkstad'])
    })

    it('accepts it in a year a plan can no longer reach: closed, or behind the lock date', async () => {
      // The year's deduction was the book depreciation (no INK2S 4.9
      // adjustment), so the tax value followed the carrying amount.
      const closed = await check({ tb: [], year: { is_closed: true, closing_entry_id: 'je-close-2026' } }, false, [lagerhus])
      expect(closed).toEqual([])
      const locked = await check({ tb: [], lockedThrough: '2026-12-31' }, false, [lagerhus])
      expect(locked).toEqual([])
    })
  })
})
