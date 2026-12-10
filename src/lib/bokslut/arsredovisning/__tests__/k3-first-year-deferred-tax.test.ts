/**
 * The uppskjuten skatt of the first K3 year after K2. The transition books
 * the opening deferred tax on the year's first day against equity (K3
 * 35.11), unless the relief in 35.27 is chosen, and the year-end's deferred
 * tax step measures the year's change from what the ledger holds, the
 * transition included, so 8940 carries only the change after it (29.22).
 * Under the relief the step computes the balansdag all the same, and the
 * årsredovisning refuses a year that carries deferred tax: K3 does not
 * settle whether it goes through the result (29.22) or equity (35.11).
 * Run here through the real step, the K3 årsredovisning's reading of it and
 * its scope checks, and what the close warns of; only the ledger's figures
 * are planted.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { emptyAnnualReportProfile } from '../compliance-types'
import { evaluateAnnualReportEligibility } from '../eligibility'
import { loadK3DeferredTaxRefusals, loadK3DeferredTaxState } from '../k3-deferred-tax'
import { buildDeferredTaxProposal } from '@/lib/bokslut/tax-provision/deferred-tax-service'
import { generateTrialBalance } from '@/lib/reports/trial-balance'

// What the ledger holds on 2240 when the step proposes and the
// årsredovisning reads.
vi.mock('@/lib/reports/trial-balance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/trial-balance')>()),
  generateTrialBalance: vi.fn(),
}))

const CO = 'co-1'
const FY2026 = { id: 'fy-2026', period_start: '2026-01-01', period_end: '2026-12-31' }

// A taxable temporary difference entered by hand: 100 000 kr on the
// transition day, so 20 600 kr at 20,6 %, and 90 000 kr on the balansdag,
// so 18 540 kr.
const ON_THE_BALANSDAG = { label: 'Byggnad', nature: 'asset', carrying_amount: 1_090_000, tax_value: 1_000_000 }

type Voucher = { id: string; source_type: string; accounts: string[] }
/** The transition voucher (commit_k3_transition): the opening deferred tax against 2091 on the year's first day. */
const TRANSITION: Voucher = { id: 'je-k3', source_type: 'system', accounts: ['2091', '2240'] }
/** The year's own deferred tax, as the step posts it (commit_deferred_tax). */
const YEARS_POSTING: Voucher = { id: 'je-deferred', source_type: 'year_end', accounts: ['8940', '2240'] }

/** The transition committed on the year: its voucher, or none under the relief, which books no deferred tax. */
function transitionRow(relief: boolean) {
  return {
    id: 'k3-transition', company_id: CO, fiscal_period_id: FY2026.id, deferred_tax_relief: relief, relief_rules: [],
    changed_principles: 'Byggnader skrivs av per komponent.', committed_at: '2026-01-15T00:00:00Z',
    ...(relief
      ? { journal_entry_id: null, opening_deferred_tax: 0, deferred_tax_items: [], journal_entry: null }
      : {
          journal_entry_id: TRANSITION.id,
          opening_deferred_tax: 20_600,
          deferred_tax_items: [{ kind: 'manual', label: 'Byggnad', carrying_amount: 1_100_000, tax_value: 1_000_000, temporary_difference: 100_000, tax_rate: 0.206, deferred_tax: 20_600 }],
          journal_entry: { status: 'posted', entry_date: FY2026.period_start },
        }),
  }
}

function books(input: { vouchers: Voucher[]; inputsSaved: boolean; relief?: boolean }) {
  return createRowsMockSupabase({
    fiscal_periods: [{
      ...FY2026, company_id: CO, opening_balance_entry_id: null, is_closed: false, locked_at: null, closing_entry_id: null, closed_externally: false,
    }],
    fiscal_period_frameworks: [{ company_id: CO, fiscal_period_id: FY2026.id, framework: 'k3', source: 'election' }],
    companies: [{ id: CO, entity_type: 'aktiebolag', accounting_framework: 'k3' }],
    company_settings: [{ company_id: CO, bookkeeping_locked_through: null }],
    journal_entries: input.vouchers.map((voucher) => ({
      id: voucher.id, company_id: CO, fiscal_period_id: FY2026.id, source_type: voucher.source_type, status: 'posted',
      source_id: null, fiscal_period: { period_end: FY2026.period_end },
      lines: voucher.accounts.map((account_number) => ({ account_number })),
    })),
    deferred_tax_assessments: input.inputsSaved
      ? [{ company_id: CO, fiscal_period_id: FY2026.id, loss_recognised: false, loss_reason: null, manual_items: [ON_THE_BALANSDAG] }]
      : [],
    // No profile saved: the årsredovisning's own question stays unanswered.
    annual_report_profiles: [],
    k3_transitions: [transitionRow(input.relief ?? false)],
    assets: [],
  }).supabase
}

/** The 2240 balance (a credit) the ledger holds, the year's first day's transition in it. */
function ledgerHolds(skatteskuld: number) {
  vi.mocked(generateTrialBalance).mockResolvedValue({
    rows: [{
      account_number: '2240', account_name: 'Avsättningar för uppskjutna skatter', account_class: 2,
      opening_debit: 0, opening_credit: 0, period_debit: 0, period_credit: skatteskuld, closing_debit: 0, closing_credit: skatteskuld,
    }],
    totalDebit: skatteskuld,
    totalCredit: skatteskuld,
    isBalanced: true,
  } as never)
}

const proposal = (supabase: ReturnType<typeof books>) =>
  buildDeferredTaxProposal(supabase as never, CO, FY2026.id, { closingDeficit: async () => 0 })

const refusals = async (supabase: ReturnType<typeof books>) =>
  (await loadK3DeferredTaxRefusals(supabase as never, CO, FY2026)).map((issue) => issue.code)

/** The K3 scope checks of a first K3 year after K2 whose transition is booked, on the balance sheet the posting left. */
async function scopeIssues(supabase: ReturnType<typeof books>, skatteskuld: number, relief = false) {
  const tbRows = [{ account_number: '2240', closing_debit: 0, closing_credit: skatteskuld }]
  const deferredTax = await loadK3DeferredTaxState(supabase as never, CO, FY2026, tbRows, [])
  const { issues } = evaluateAnnualReportEligibility({
    entityType: 'aktiebolag',
    framework: 'k3',
    periodStart: FY2026.period_start,
    periodEnd: FY2026.period_end,
    profile: {
      ...emptyAnnualReportProfile(CO, FY2026.id),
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
      previous_year_framework: 'k2',
      has_other_temporary_differences: true,
    },
    metrics: {
      current: { employees: 2, balance_sheet_total: 1_000_000, net_revenue: 2_000_000 },
      previous: { employees: 2, balance_sheet_total: 900_000, net_revenue: 1_800_000 },
    },
    k3: {
      firstYear: 'after_k2',
      temporaryDifferenceHints: [],
      deferredTax,
      transition: {
        this_year: true, earlier: false, year_name: null, committed: true, journal_entry_id: relief ? null : TRANSITION.id,
        voucher_date: relief ? null : FY2026.period_start, transition_date: FY2026.period_start, deferred_tax_relief: relief,
      },
    },
  })
  return { deferredTax, issues }
}

beforeEach(() => {
  vi.mocked(generateTrialBalance).mockReset()
})

describe('the uppskjuten skatt of the first K3 year after K2', () => {
  it('measures the year from the transition, so 8940 carries only the change after it, and the årsredovisning reads the year as computed (K3 35.11, 29.22)', async () => {
    // The transition's 20 600 kr, and no inputs saved for the year: the
    // step proposes nothing, and the close warns of what the årsredovisning
    // would refuse. Its own question on temporary differences is not the
    // close's to answer.
    ledgerHolds(20_600)
    const unsaved = books({ vouchers: [TRANSITION], inputsSaved: false })
    const waiting = await proposal(unsaved)
    expect(waiting?.snapshot).toMatchObject({ opening: 20_600, needsInputs: true })
    expect(waiting?.proposal).toBeNull()
    expect(await refusals(unsaved)).toEqual(['AR-K3-DEFERRED-TAX-NOT-COMPUTED'])

    // The year's inputs saved: 18 540 kr on the balansdag, 2 060 kr less
    // than the transition booked against equity.
    const saved = books({ vouchers: [TRANSITION], inputsSaved: true })
    const built = await proposal(saved)
    expect(built?.snapshot).toMatchObject({ opening: 20_600, closing: 18_540, change: -2_060, needsInputs: false })
    expect(built?.proposal?.lines).toEqual([
      expect.objectContaining({ account_number: '8940', debit_amount: 0, credit_amount: 2_060 }),
      expect.objectContaining({ account_number: '2240', debit_amount: 2_060, credit_amount: 0 }),
    ])
    // Not posted yet, and the transition voucher is not the year's posting:
    // the way back is to post, never a storno of the transition.
    const unposted = await scopeIssues(saved, 20_600)
    expect(unposted.deferredTax).toMatchObject({ basis: 'inputs', computed: 18_540 })
    expect(unposted.issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-MISMATCH'])
    expect(unposted.issues[0].remediation).not.toMatch(/storno/)
    expect(await refusals(saved)).toEqual(['AR-K3-DEFERRED-TAX-MISMATCH'])

    // Posted: the balance sheet holds what the step computes.
    ledgerHolds(18_540)
    const posted = books({ vouchers: [TRANSITION, YEARS_POSTING], inputsSaved: true })
    const afterPosting = await scopeIssues(posted, 18_540)
    expect(afterPosting.deferredTax).toMatchObject({ basis: 'posted', balanceSheet: { liability: 18_540, asset: 0 }, computed: 18_540 })
    expect(afterPosting.issues).toEqual([])
    expect(await refusals(posted)).toEqual([])
  })

  it('under the 35.27 relief books none at the transition and computes the balansdag under kapitel 29 all the same, and the årsredovisning refuses the year that carries it (K3 35.27, 29.22, 35.11)', async () => {
    ledgerHolds(0)
    const saved = books({ vouchers: [], inputsSaved: true, relief: true })
    const built = await proposal(saved)
    expect(built?.snapshot).toMatchObject({ opening: 0, closing: 18_540, change: 18_540 })
    expect(built?.proposal?.lines).toEqual([
      expect.objectContaining({ account_number: '8940', debit_amount: 18_540, credit_amount: 0 }),
      expect.objectContaining({ account_number: '2240', debit_amount: 0, credit_amount: 18_540 }),
    ])
    // Said before the close posts it, and not taken back by posting it.
    expect(await refusals(saved)).toEqual(['AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED'])

    ledgerHolds(18_540)
    const posted = books({ vouchers: [YEARS_POSTING], inputsSaved: true, relief: true })
    expect((await scopeIssues(posted, 18_540, true)).issues.map((issue) => issue.code)).toEqual(['AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED'])
    expect(await refusals(posted)).toEqual(['AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED'])
  })
})
