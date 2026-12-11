/**
 * The underskott the year-end's deferred tax step posts with is the one the
 * K3 årsredovisning reads after the close (closingDeficitAfterClose): the
 * close posts the balansdag revaluation after the dispositions step, and
 * the declaration's result counts it, so the step counts it while it is
 * pending. Run here through the real computation on books that move as the
 * close and a reopen move them; only the ledger's figures are planted.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { emptyAnnualReportProfile } from '../compliance-types'
import { evaluateAnnualReportEligibility } from '../eligibility'
import { loadK3DeferredTaxState } from '../k3-deferred-tax'
import { closingDeficitOnLedger, requireClosingRatesForDeferredTax } from '@/lib/bokslut/dispositions-proposal-builder'
import { buildDeferredTaxProposal, DeferredTaxClosingRateMissingError } from '@/lib/bokslut/tax-provision/deferred-tax-service'
import { readYearResult } from '@/lib/bokslut/tax-provision/result-before-tax'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { ClosingRateUnavailableError, executeCurrencyRevaluation } from '@/lib/bookkeeping/currency-revaluation'
import { fetchExchangeRate } from '@/lib/currency/riksbanken'

// The year's result as the declaration reads it: what the ledger holds in
// each phase below.
vi.mock('@/lib/bokslut/tax-provision/result-before-tax', () => ({ readYearResult: vi.fn() }))

// What the ledger holds on 2240 and 1370 when the step proposes.
vi.mock('@/lib/reports/trial-balance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/trial-balance')>()),
  generateTrialBalance: vi.fn(),
}))

// No tax adjustments, no fonder and no bolagsskatt booked: the taxable
// result is the year's result.
vi.mock('@/lib/bokslut/tax-provision/tax-adjustment-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/tax-provision/tax-adjustment-service')>()),
  loadTaxAdjustmentSnapshot: vi.fn(async () => ({ items: [], nonDeductibleExpenses: 0, nonTaxableIncome: 0, deficitCarryforward: 0 })),
  loadBuildingTaxAdjustment: vi.fn(async () => ({ net: 0, lines: [], warnings: [] })),
}))
vi.mock('@/lib/bokslut/tax-provision/bolagsskatt-calculator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/tax-provision/bolagsskatt-calculator')>()),
  getBookedBolagsskatt: vi.fn(async () => 0),
}))
vi.mock('@/lib/bokslut/reserves/periodiseringsfond-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bokslut/reserves/periodiseringsfond-service')>()),
  listExistingPeriodiseringsfonder: vi.fn(async () => []),
}))

// The balansdag rate: EUR at 11,00 kr. No valutakonton.
vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: vi.fn(async (currency: string) => (currency === 'EUR' ? { currency, rate: 11, date: '2025-12-31' } : null)),
}))
vi.mock('@/lib/bookkeeping/cash-account-revaluation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/cash-account-revaluation')>()),
  assessForeignCashAccounts: vi.fn(async () => ({ revaluable: [], excluded: [] })),
}))

const CO = 'co-1'
const FY2025 = { id: 'fy-2025', period_start: '2025-01-01', period_end: '2025-12-31' }

// A kundfordran of 10 000 EUR invoiced at 11,50 kr, open on the balansdag:
// the close revalues it to 11,00 kr, a loss of 5 000 kr on 7960.
const RECEIVABLE = {
  id: 'inv-1', company_id: CO, document_type: 'invoice', currency: 'EUR', status: 'sent',
  invoice_date: '2025-11-14', invoice_number: '1001', total: 10_000, paid_amount: 0,
  exchange_rate: 11.5, journal_entry_id: 'je-invoice', paid_at: null,
}

type Voucher = { id: string; source_type: string; status: string; source_id?: string | null; accounts: string[] }

/** The deferred tax the step posts, once it has: year_end, 8940 against 1370. */
const deferredTaxVoucher = (status = 'posted'): Voucher => ({ id: 'je-deferred', source_type: 'year_end', status, accounts: ['8940', '1370'] })
/** The year's own balansdag revaluation (source_id null), as step 2 of the close posts it. */
const revaluation = (id: string, status: string): Voucher => ({ id, source_type: 'currency_revaluation', status, source_id: null, accounts: ['1510', '7960'] })
/** The återföring of last year's revaluation on the year's first day: not the year's own, and it stands throughout. */
const ATEFORING: Voucher = { id: 'je-ateforing', source_type: 'currency_revaluation', status: 'posted', source_id: 'je-reval-2024', accounts: ['1510', '3960'] }

function books(input: { year: { is_closed: boolean; closing_entry_id: string | null }; vouchers: Voucher[]; framework?: 'k2' | 'k3' }) {
  return createRowsMockSupabase({
    fiscal_periods: [{
      ...FY2025, company_id: CO, opening_balance_entry_id: null, locked_at: null, closed_externally: false, ...input.year,
    }],
    fiscal_period_frameworks: [{ company_id: CO, fiscal_period_id: FY2025.id, framework: input.framework ?? 'k3', source: 'election' }],
    companies: [{ id: CO, entity_type: 'aktiebolag', accounting_framework: 'k3' }],
    company_settings: [{ company_id: CO, accounting_method: 'accrual', defer_invoice_booking: false, bookkeeping_locked_through: null }],
    invoices: [RECEIVABLE],
    supplier_invoices: [],
    invoice_payments: [],
    journal_entries: input.vouchers.map((voucher) => ({
      id: voucher.id, company_id: CO, fiscal_period_id: FY2025.id, source_type: voucher.source_type,
      status: voucher.status, source_id: voucher.source_id ?? null, fiscal_period: { period_end: FY2025.period_end },
      lines: voucher.accounts.map((account_number) => ({ account_number })),
    })),
    // The loss judged recoverable (K3 29.29), nothing else.
    deferred_tax_assessments: [{
      company_id: CO, fiscal_period_id: FY2025.id, loss_recognised: true, loss_reason: 'Ny kund från januari', manual_items: [],
    }],
    assets: [],
  }).supabase
}

/** The year's result before tax as the ledger holds it, the revaluation in it once posted. */
function ledgerResult(beforeTax: number) {
  vi.mocked(readYearResult).mockResolvedValue({ beforeDispositions: beforeTax, beforeTax })
}

function k3Profile() {
  return {
    ...emptyAnnualReportProfile(CO, FY2025.id),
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
    has_other_temporary_differences: true,
  }
}

/** The K3 scope checks of the year's årsredovisning, on the balance sheet the posting left. */
async function reportIssues(supabase: ReturnType<typeof books>, fordran: number) {
  const tbRows = [{ account_number: '1370', closing_debit: fordran, closing_credit: 0 }]
  const deferredTax = await loadK3DeferredTaxState(supabase as never, CO, FY2025, tbRows, [])
  const { issues } = evaluateAnnualReportEligibility({
    entityType: 'aktiebolag',
    framework: 'k3',
    periodStart: FY2025.period_start,
    periodEnd: FY2025.period_end,
    profile: k3Profile(),
    metrics: {
      current: { employees: 2, balance_sheet_total: 1_000_000, net_revenue: 2_000_000 },
      previous: { employees: 2, balance_sheet_total: 900_000, net_revenue: 1_800_000 },
    },
    k3: { firstYear: 'not_first', temporaryDifferenceHints: [], deferredTax },
  })
  return { deferredTax, issues }
}

beforeEach(() => {
  // Back to the EUR rate above after a test that takes it away.
  vi.mocked(fetchExchangeRate).mockReset()
  vi.mocked(generateTrialBalance).mockReset()
  vi.mocked(generateTrialBalance).mockResolvedValue({ rows: [], totalDebit: 0, totalCredit: 0, isBalanced: true } as never)
})

describe('the K3 deferred tax on a recognised loss across the close', () => {
  it('posts with the underskott the close leaves, so the closed year, a reopen and a second close all hold', async () => {
    // Before the close: a loss of 100 000 kr on the ledger, and the
    // revaluation the close will post (5 000 kr) still pending.
    const open = books({ year: { is_closed: false, closing_entry_id: null }, vouchers: [ATEFORING] })
    ledgerResult(-100_000)
    expect(await closingDeficitOnLedger(open as never, CO, FY2025.id)).toBe(105_000)
    // The step's proposal, as the dispositions route posts it.
    const built = await buildDeferredTaxProposal(open as never, CO, FY2025.id, {
      closingDeficit: () => closingDeficitOnLedger(open as never, CO, FY2025.id),
    })
    expect(built?.snapshot.closingDeficit).toBe(105_000)
    // 105 000 kr at 20,6 %: a skattefordran of 21 630 kr.
    expect(built?.proposal?.lines).toEqual([
      expect.objectContaining({ account_number: '8940', credit_amount: 21_630 }),
      expect.objectContaining({ account_number: '1370', debit_amount: 21_630 }),
    ])
    const fordran = 21_630

    // Closed: the revaluation is posted and the ledger holds it, so it is no
    // longer pending (the open receivable would count it a second time).
    const closed = books({
      year: { is_closed: true, closing_entry_id: 'je-close' },
      vouchers: [ATEFORING, deferredTaxVoucher(), revaluation('je-reval', 'posted')],
    })
    ledgerResult(-105_000)
    const afterClose = await reportIssues(closed, fordran)
    expect(afterClose.deferredTax).toMatchObject({ basis: 'posted', balanceSheet: { liability: 0, asset: 21_630 }, computed: -21_630 })
    expect(afterClose.issues).toEqual([])

    // Opened again: the reopen stornoes the revaluation, so it is pending
    // again, and the deferred tax posted stands.
    const reopened = books({
      year: { is_closed: false, closing_entry_id: null },
      vouchers: [ATEFORING, deferredTaxVoucher(), revaluation('je-reval', 'reversed'), { id: 'je-storno', source_type: 'storno', status: 'posted', accounts: ['1510', '7960'] }],
    })
    ledgerResult(-100_000)
    const afterReopen = await reportIssues(reopened, fordran)
    expect(afterReopen.deferredTax.computed).toBe(-21_630)
    expect(afterReopen.issues).toEqual([])

    // Closed a second time: a new revaluation is posted.
    const closedAgain = books({
      year: { is_closed: true, closing_entry_id: 'je-close-2' },
      vouchers: [
        ATEFORING,
        deferredTaxVoucher(),
        revaluation('je-reval', 'reversed'),
        { id: 'je-storno', source_type: 'storno', status: 'posted', accounts: ['1510', '7960'] },
        revaluation('je-reval-2', 'posted'),
      ],
    })
    ledgerResult(-105_000)
    const afterSecondClose = await reportIssues(closedAgain, fordran)
    expect(afterSecondClose.deferredTax.computed).toBe(-21_630)
    expect(afterSecondClose.issues).toEqual([])
  })

  it("counts the result of the storno the close posts for a month end's half left alone, apart from the valuation", async () => {
    // A month end's pair (currency-revaluation-monthly.ts) whose revaluation
    // of 30 June was stornoed by hand: its återföring of 1 July stands alone
    // and books 2 000 kr on 7960 against the loss of the month. The close
    // stornoes it on the balansdag, before it values the balansdag.
    const line = (account_number: string, debit_amount: number, credit_amount: number) => ({ account_number, debit_amount, credit_amount })
    const entry = (row: Record<string, unknown>) => ({ company_id: CO, fiscal_period_id: FY2025.id, ...row })
    const supabase = createRowsMockSupabase({
      fiscal_periods: [{ ...FY2025, company_id: CO, opening_balance_entry_id: null }],
      companies: [{ id: CO, entity_type: 'aktiebolag' }],
      company_settings: [{ company_id: CO, accounting_method: 'accrual', defer_invoice_booking: false }],
      invoices: [RECEIVABLE],
      supplier_invoices: [],
      invoice_payments: [],
      journal_entries: [
        entry({ id: 'je-june', source_type: 'currency_revaluation', source_id: null, status: 'reversed', entry_date: '2025-06-30',
          lines: [line('1510', 0, 2000), line('7960', 2000, 0)] }),
        entry({ id: 'je-june-storno', source_type: 'storno', source_id: null, reverses_id: 'je-june', status: 'posted', entry_date: '2025-06-30',
          lines: [line('1510', 2000, 0), line('7960', 0, 2000)] }),
        entry({ id: 'je-july', source_type: 'currency_revaluation', source_id: 'je-june', status: 'posted', entry_date: '2025-07-01',
          lines: [line('1510', 2000, 0), line('7960', 0, 2000)] }),
      ],
    }).supabase
    vi.mocked(fetchExchangeRate).mockResolvedValue({ currency: 'EUR', rate: 11, date: '2025-12-31' })
    // The ledger holds the återföring's 2 000 kr: an underskott of 100 000 kr.
    ledgerResult(-100_000)

    // The valuation's loss of 5 000 kr and the storno's 2 000 kr: 107 000 kr.
    expect(await closingDeficitOnLedger(supabase as never, CO, FY2025.id)).toBe(107_000)
  })

  it('counts no revaluation where the close posts none', async () => {
    const supabase = createRowsMockSupabase({
      fiscal_periods: [{ ...FY2025, company_id: CO, opening_balance_entry_id: null }],
      companies: [{ id: CO, entity_type: 'aktiebolag' }],
      company_settings: [{ company_id: CO, accounting_method: 'accrual', defer_invoice_booking: false }],
      invoices: [],
      supplier_invoices: [],
      journal_entries: [],
    }).supabase
    ledgerResult(-100_000)
    expect(await closingDeficitOnLedger(supabase as never, CO, FY2025.id)).toBe(100_000)
  })

  it('is not posted while the close lacks a closing rate, as the close refuses to run then', async () => {
    const open = books({ year: { is_closed: false, closing_entry_id: null }, vouchers: [ATEFORING] })
    ledgerResult(-100_000)
    // Riksbanken has no EUR rate for the balansdag yet.
    vi.mocked(fetchExchangeRate).mockResolvedValue(null)

    // The close's revaluation step refuses on these books, before it posts.
    await expect(executeCurrencyRevaluation(open as never, CO, FY2025.period_end, FY2025.id)).rejects.toBeInstanceOf(
      ClosingRateUnavailableError,
    )
    // The preview leaves EUR out: 100 000 kr, where the close will leave 105 000 kr.
    expect(await closingDeficitOnLedger(open as never, CO, FY2025.id)).toBe(100_000)
    // So the step refuses too, naming the currency and the balansdag.
    const refusal = requireClosingRatesForDeferredTax(open as never, CO, FY2025)
    await expect(refusal).rejects.toBeInstanceOf(DeferredTaxClosingRateMissingError)
    await expect(refusal).rejects.toMatchObject({
      code: 'DEFERRED_TAX_CLOSING_RATE_MISSING',
      missingRates: [{ currency: 'EUR', date: '2025-12-31' }],
      message: expect.stringContaining('Ingen valutakurs från Riksbanken finns för EUR per 2025-12-31.'),
    })

    // A K2 year has no deferred tax to hold back: the step refuses it on its own.
    const k2 = books({ year: { is_closed: false, closing_entry_id: null }, vouchers: [ATEFORING], framework: 'k2' })
    await expect(requireClosingRatesForDeferredTax(k2 as never, CO, FY2025)).resolves.toBeUndefined()

    // Published: the step goes ahead, with the underskott the close leaves.
    vi.mocked(fetchExchangeRate).mockResolvedValue({ currency: 'EUR', rate: 11, date: '2025-12-31' })
    await expect(requireClosingRatesForDeferredTax(open as never, CO, FY2025)).resolves.toBeUndefined()
    expect(await closingDeficitOnLedger(open as never, CO, FY2025.id)).toBe(105_000)
  })
})
