import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { buildingTaxAdjustment, laterTaxPlanWarning } from '@/lib/bokslut/assets/building-tax'
import { emptyAnnualReportProfile } from '../compliance-types'
import { evaluateAnnualReportEligibility } from '../eligibility'
import { deferredTaxOnBalanceSheet, deferredTaxStepAccess, loadK3DeferredTaxState } from '../k3-deferred-tax'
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
  it('reads the skatteskuld and the skattefordran each on its own K3 post, to the öre', () => {
    // Both posts' whole BAS ranges count, as the balance sheet shows them,
    // and neither is netted against the other.
    expect(
      deferredTaxOnBalanceSheet([tb('2240', 0, 2_543.07), tb('2241', 0, 400), tb('1370', 1_000, 0), tb('1930', 50_000, 0)]),
    ).toEqual({ liability: 2_943.07, asset: 1_000 })
    expect(deferredTaxOnBalanceSheet([tb('1370', 5_150, 0)])).toEqual({ liability: 0, asset: 5_150 })
    expect(deferredTaxOnBalanceSheet([tb('1930', 1_000, 0)])).toEqual({ liability: 0, asset: 0 })
  })
})

/** What stands between the year and the deferred tax step, as the step's writes are refused. */
describe('deferredTaxStepAccess', () => {
  const open = { is_closed: false, locked_at: null, closing_entry_id: null, closed_externally: false }

  it('reads the lock date only when it covers the year’s last day, the day the step posts on', () => {
    expect(deferredTaxStepAccess(Y2026, open, '2026-12-31').lockedThrough).toBe('2026-12-31')
    expect(deferredTaxStepAccess(Y2026, open, '2027-03-31').lockedThrough).toBe('2027-03-31')
    expect(deferredTaxStepAccess(Y2026, open, '2026-12-30').lockedThrough).toBeNull()
    expect(deferredTaxStepAccess(Y2026, open, null)).toEqual({ lockedThrough: null, year: null })
  })

  it('tells a year closed with a bokslut here from one marked closed in an earlier program, and from a locked one', () => {
    expect(deferredTaxStepAccess(Y2026, { ...open, is_closed: true, locked_at: '2027-02-01T00:00:00Z', closing_entry_id: 'je-close' }, null).year).toBe('closed')
    // A reopen that stopped midway: open again, the closing entry still on it.
    expect(deferredTaxStepAccess(Y2026, { ...open, closing_entry_id: 'je-close' }, null).year).toBe('closed')
    expect(deferredTaxStepAccess(Y2026, { ...open, is_closed: true, closed_externally: true }, null).year).toBe('marked_closed')
    expect(deferredTaxStepAccess(Y2026, { ...open, locked_at: '2027-02-01T00:00:00Z' }, null).year).toBe('locked')
  })
})

/**
 * What the year-end's deferred tax step computes for the year now stands
 * behind the balance sheet: on the temporary differences and underskott on
 * the balansdag (K3 29.14, 29.17-29.19), at the rates decided before it
 * (29.25), a skattefordran assessed again every balansdag (29.30). One rule
 * whether or not the year has posted: the posting decides only the way
 * back. Neither a posting nor inputs, with a balance or a yes, is not
 * computed.
 */
describe('the K3 scope checks on the books as they stand', () => {
  const CO = 'co-1'
  const FY2025 = {
    id: 'fy-2025', company_id: CO, period_start: '2025-01-01', period_end: '2025-12-31',
    is_closed: true, locked_at: '2026-03-01T00:00:00Z', closing_entry_id: 'je-close-2025',
  }
  const FY2026 = {
    id: 'fy-2026', company_id: CO, period_start: '2026-01-01', period_end: '2026-12-31',
    is_closed: false, locked_at: null as string | null, closing_entry_id: null as string | null, closed_externally: false,
  }
  const FY2027 = {
    id: 'fy-2027', company_id: CO, period_start: '2027-01-01', period_end: '2027-12-31',
    is_closed: false, locked_at: null, closing_entry_id: null, closed_externally: false,
  }
  const ENDS: Record<string, string> = { 'fy-2025': '2025-12-31', 'fy-2026': '2026-12-31', 'fy-2027': '2027-12-31' }
  // A taxable difference of 50 000 kr at 20,6 %: a skatteskuld of 10 300 kr.
  const GIVES_10_300 = [{ label: 'Pågående arbete', nature: 'asset', carrying_amount: 150_000, tax_value: 100_000 }]
  // The same difference at 100 000 kr: 20 600 kr.
  const GIVES_20_600 = [{ label: 'Pågående arbete', nature: 'asset', carrying_amount: 200_000, tax_value: 100_000 }]
  // The year's deferred tax posted at 10 300 kr from GIVES_10_300.
  const POSTED_10_300 = {
    tb: [{ account: '2240', credit: 10_300 }],
    vouchers: [{ year: 'fy-2026', accounts: ['8940', '2240'] }],
    items: [{ year: 'fy-2026', kind: 'manual', deferred_tax: 10_300 }],
    inputs: { manual_items: GIVES_10_300 },
  }

  function books(input: {
    tb: Array<{ account: string; debit?: number; credit?: number }>
    vouchers?: Array<{ year: string; accounts: string[]; source_type?: string }>
    items?: Array<{ year: string; kind: string; deferred_tax: number }>
    inputs?: { loss_recognised?: boolean; loss_reason?: string | null; manual_items?: unknown[] }
    year?: Partial<typeof FY2026>
    lockedThrough?: string | null
  }) {
    const { supabase, tables } = createRowsMockSupabase({
      fiscal_periods: [FY2025, { ...FY2026, ...input.year }, FY2027],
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
      // No planenlig avskrivning posted: a building's carrying amount is its cost.
      depreciation_schedules: [],
    })
    const tbRows = input.tb.map((row) => tb(row.account, row.debit ?? 0, row.credit ?? 0))
    return { supabase, tbRows, tables }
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

  it('refuses an imported 1370 and 2240 that net to nothing, with neither a posting nor saved inputs, as not computed', async () => {
    // The årsredovisning shows each post: neither has anything computed behind it.
    const issues = await check({ tb: [{ account: '1370', debit: 10_000 }, { account: '2240', credit: 10_000 }] }, false)
    expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-NOT-COMPUTED'])
    expect(issues[0].message).toMatch(/skattefordran 10\s000\skr och skatteskuld 10\s000\skr/)
  })

  it('refuses a balance on both posts where the saved inputs give their net, as the year-end posts it on one (K3 29.32)', async () => {
    const issues = await check(
      { tb: [{ account: '2240', credit: 15_300 }, { account: '1370', debit: 5_000 }], inputs: { manual_items: GIVES_10_300 } },
      true,
    )
    expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-MISMATCH'])
    expect(issues[0].message).toMatch(/för året nu \(skatteskuld 10\s300\skr\)/)
    expect(issues[0].message).toMatch(/K3 29\.32/)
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

  it('passes a posted year the computation still gives, also one that closed at zero', async () => {
    expect(await check(POSTED_10_300, true)).toEqual([])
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

  it('holds a posted year to the computation, not to its posting: inputs saved again after it', async () => {
    const issues = await check({ ...POSTED_10_300, inputs: { manual_items: GIVES_20_600 } }, true)
    expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-MISMATCH'])
    expect(issues[0].message).toMatch(/\(skatteskuld 10\s300\skr\) stämmer inte med den som bokslutet beräknar för året nu \(skatteskuld 20\s600\skr\)/)
    // The posting decides the way back: a storno and a new posting, in the bokslut.
    expect(issues[0].remediation).toMatch(/storno/)
    expect(issues[0].way_out).toBe('bokslut')
  })

  it('holds a posted year to the computation, not to its posting: a tax plan stated after it', async () => {
    // Posted while Lagerhus had no plan: the plan was missing, nothing else.
    const before = await check(POSTED_10_300, true, [building('Lagerhus', { tax_depreciation_rate: null })])
    expect(before.map((issue) => issue.code)).toEqual(['AR-K3-TAX-PLAN-MISSING'])
    expect(before[0].remediation).toMatch(/storno/)
    // The plan stated (2 % a year, reaching the open year): the building's
    // difference, 1 000 000 kr carried against a tax value of 860 000 kr, is
    // 28 840 kr of skatteskuld more than the posting holds.
    const after = await check(POSTED_10_300, true, [building('Lagerhus')])
    expect(after.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-MISMATCH'])
    expect(after[0].message).toMatch(/för året nu \(skatteskuld 39\s140\skr\)/)
    expect(after[0].remediation).toMatch(/storno/)
  })

  it('reads the computation from the inputs and the register, never from the posted items or a trial balance', async () => {
    const { supabase, tbRows, tables } = books(POSTED_10_300)
    const state = await loadK3DeferredTaxState(supabase as never, CO, FY2026, tbRows, [])
    expect(state).toEqual({
      balanceSheet: { liability: 10_300, asset: 0 },
      basis: 'posted',
      computed: 10_300,
      access: { lockedThrough: null, year: null },
      withoutTaxPlan: [],
      laterTaxPlan: [],
    })
    expect(tables()).not.toContain('deferred_tax_items')
    expect(mockTrialBalance).not.toHaveBeenCalled()
  })

  describe('the way to the step from a year that does not take it now', () => {
    const notComputed = async (input: Partial<Parameters<typeof books>[0]>) => {
      const issues = await check({ tb: [{ account: '2240', credit: 10_300 }], ...input }, false)
      expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-NOT-COMPUTED'])
      return issues[0]
    }

    it('sends a year closed with a bokslut to its owner, then to the step and the bokslut again', async () => {
      const closed = await notComputed({ year: { is_closed: true, locked_at: '2027-02-01T00:00:00Z', closing_entry_id: 'je-close-2026' } })
      expect(closed.way_out).toBe('reopen_year')
      expect(closed.remediation).toMatch(/^Bokslutet för räkenskapsåret är gjort, och bara företagets ägare eller en administratör på redovisningsbyrån kan öppna året igen, med Öppna igen under Inställningar, Räkenskapsår\./)
      expect(closed.remediation).toMatch(/Gör sedan bokslutet för året igen\.$/)
    })

    it('sends a year marked closed in an earlier program, or a locked one, to an owner or admin', async () => {
      const marked = await notComputed({ year: { is_closed: true, closed_externally: true } })
      expect(marked.way_out).toBe('reopen_year')
      expect(marked.remediation).toMatch(/en ägare eller administratör öppnar det igen med Öppna igen/)
      const locked = await notComputed({ year: { locked_at: '2027-02-01T00:00:00Z' } })
      expect(locked.way_out).toBe('unlock_year')
      expect(locked.remediation).toMatch(/en ägare eller administratör låser upp det med Lås upp/)
    })

    it('moves the company lock date first, also for a closed year', async () => {
      const behind = await notComputed({ lockedThrough: '2026-12-31' })
      expect(behind.way_out).toBe('lock_date')
      expect(behind.remediation).toMatch(/^Företagets bokföringslås \(Bokföring låst t\.o\.m\. 2026-12-31\)/)
      expect(behind.remediation).not.toMatch(/Öppna igen|Lås upp/)
      const both = await notComputed({ lockedThrough: '2026-12-31', year: { is_closed: true, closing_entry_id: 'je-close-2026' } })
      expect(both.way_out).toBe('lock_date')
      const steps = both.remediation ?? ''
      expect(steps.indexOf('Inställningar, Bokföring')).toBeGreaterThanOrEqual(0)
      expect(steps.indexOf('Inställningar, Bokföring')).toBeLessThan(steps.indexOf('Inställningar, Räkenskapsår'))
    })

    it('takes an open year straight to the bokslut, a lock date inside the year aside', async () => {
      expect((await notComputed({})).way_out).toBe('bokslut')
      expect((await notComputed({ lockedThrough: '2026-06-30' })).way_out).toBe('bokslut')
    })
  })

  describe('real property with no tax plan stated (K3 29.14, 29.15, 29.17)', () => {
    const lagerhus = building('Lagerhus', { tax_depreciation_rate: null })

    it('refuses it while a plan stated now still reaches the year', async () => {
      const issues = await check({ tb: [] }, false, [lagerhus])
      expect(issues.map((issue) => issue.code)).toEqual(['AR-K3-TAX-PLAN-MISSING'])
    })

    it('names each one held on the balansdag, never mark, one sold before it, or one with a plan for a later year', async () => {
      const { supabase, tbRows } = books({ tb: [], vouchers: [{ year: 'fy-2026', accounts: ['8940', '2240'] }] })
      const state = await loadK3DeferredTaxState(supabase as never, CO, FY2026, tbRows, [
        building('Kontorshus'),
        lagerhus,
        building('Verkstad', { tax_plan_applies_from: '2027-01-01' }),
        building('Tomt', { category: 'land', tax_depreciation_rate: null }),
        building('Sålt hus', { tax_depreciation_rate: null, disposed_at: '2026-03-31' }),
      ])
      expect(state.withoutTaxPlan).toEqual(['Lagerhus'])
    })

    // 2026 was closed when Verkstad's plan was stated, so the database set
    // it to apply from 2027; then 2026 was opened again. 2026 was declared
    // without the plan: nothing waits on one there, and neither its deferred
    // tax nor its INK2S 4.9 moves. 2027 takes the plan. Within reach again,
    // 2026 says so as a warning, never a block.
    it('leaves a year declared without the plan as it was, also once it is opened again, and the next year takes it', async () => {
      const verkstad = building('Verkstad', { tax_plan_applies_from: '2027-01-01' })
      const input = { tb: [{ account: '2240', credit: 10_300 }], inputs: { manual_items: GIVES_10_300 } }
      expect(await check(input, true, [verkstad])).toEqual([
        expect.objectContaining({ code: 'AR-K3-TAX-PLAN-LATER-YEAR', severity: 'warning' }),
      ])
      const year = books(input)
      const withPlan = await loadK3DeferredTaxState(year.supabase as never, CO, FY2026, year.tbRows, [verkstad])
      const without = await loadK3DeferredTaxState(books(input).supabase as never, CO, FY2026, year.tbRows, [])
      expect(withPlan.withoutTaxPlan).toEqual([])
      expect(withPlan.laterTaxPlan).toEqual(['Verkstad'])
      expect(withPlan.computed).toBe(without.computed)
      // INK2S 4.9 of 2026: no adjustment, the book depreciation the deduction.
      expect(buildingTaxAdjustment([{ asset: verkstad, book: 30_000 }], FY2026)).toMatchObject({ net: 0, lines: [{ tax: null }] })
      const next = books({ tb: [] })
      const nextYear = await loadK3DeferredTaxState(next.supabase as never, CO, FY2027, next.tbRows, [verkstad])
      expect(nextYear.withoutTaxPlan).toEqual([])
      expect(nextYear.laterTaxPlan).toEqual([])
      expect(nextYear.computed).toBeGreaterThan(0)
      expect(buildingTaxAdjustment([{ asset: verkstad, book: 30_000 }], FY2027).lines[0].tax).not.toBeNull()
    })

    // Auto-lock put 2026 behind the lock date before its bokslut, and
    // Verkstad's plan was stated then, so it applies from 2027. Once the
    // lock date moves back, a plan stated now reaches 2026 again: the year
    // says the plan applies later, as a warning, never a block.
    it('warns of a plan stated while the year was behind the lock date once the lock date moves back', async () => {
      const verkstad = building('Verkstad', { tax_plan_applies_from: '2027-01-01' })
      expect(await check({ tb: [], lockedThrough: '2027-02-28' }, false, [verkstad])).toEqual([])
      expect(await check({ tb: [], lockedThrough: '2025-12-31' }, false, [verkstad])).toEqual([
        { code: 'AR-K3-TAX-PLAN-LATER-YEAR', severity: 'warning', section: 'scope', message: laterTaxPlanWarning(['Verkstad']) },
      ])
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
