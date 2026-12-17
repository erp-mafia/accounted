import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse } from '@/tests/helpers'
import type { KPIReport } from '@/types'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

// Legacy generators are mocked as spies: the no-dimension hot path must never
// call them, the dimension path must still route through them. The pure
// builders (buildIncomeStatementFromRows, assembleMonthlyBreakdown) stay real
// so the happy path asserts the full KPI JSON end to end.
// Partial: the KPI rows and the year-end exclusion use the module's real
// helpers (buildTrialBalanceRows).
vi.mock('@/lib/reports/trial-balance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/trial-balance')>()),
  generateTrialBalance: vi.fn(),
}))
vi.mock('@/lib/reports/ar-ledger', () => ({
  generateARLedger: vi.fn(),
}))
vi.mock('@/lib/reports/supplier-ledger', () => ({
  generateSupplierLedger: vi.fn(),
}))
vi.mock('@/lib/reports/income-statement', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reports/income-statement')>()
  return { ...actual, generateIncomeStatement: vi.fn() }
})
vi.mock('@/lib/reports/monthly-breakdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reports/monthly-breakdown')>()
  return { ...actual, generateMonthlyBreakdown: vi.fn() }
})

// The data status reads its own tables; it is covered in
// lib/reports/__tests__/data-status.test.ts. Mocked here so its reads do not
// draw from the queued client the report consumes in order.
vi.mock('@/lib/reports/data-status', () => ({ buildReportDataStatus: vi.fn() }))

import { GET } from '../route'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { generateARLedger } from '@/lib/reports/ar-ledger'
import { generateSupplierLedger } from '@/lib/reports/supplier-ledger'
import { generateIncomeStatement } from '@/lib/reports/income-statement'
import { generateMonthlyBreakdown } from '@/lib/reports/monthly-breakdown'
import { buildReportDataStatus, type ReportDataStatus } from '@/lib/reports/data-status'

const mockTrialBalance = vi.mocked(generateTrialBalance)
const mockARLedger = vi.mocked(generateARLedger)
const mockSupplierLedger = vi.mocked(generateSupplierLedger)
const mockIncomeStatement = vi.mocked(generateIncomeStatement)
const mockMonthlyBreakdown = vi.mocked(generateMonthlyBreakdown)
const mockDataStatus = vi.mocked(buildReportDataStatus)

const DATA_STATUS: ReportDataStatus = {
  computed_at: '2026-03-15T09:00:00.000Z',
  range: { from: '2026-01-01', to: '2026-03-31' },
  period: { period_id: 'period-1', name: '2026', status: 'open', lock_date: null },
  accounting_method: 'accrual',
  unbooked_transactions: 7,
  draft_entries: 0,
  bank: { feed_status: 'active', last_sync_at: '2026-02-20T06:00:00Z', stale: true, reconciled_through: null },
  preliminary: true,
  caveats: [],
}

const noParams = { params: Promise.resolve({}) }

function authed() {
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
}

function unauthed() {
  requireAuthMock.mockResolvedValue({
    user: null,
    supabase,
    error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  })
}

function makePeriod(overrides: Record<string, unknown> = {}) {
  return {
    id: 'period-1',
    company_id: 'company-1',
    period_start: '2026-01-01',
    period_end: '2026-03-31',
    is_closed: false,
    opening_balance_entry_id: null,
    ...overrides,
  }
}

/** Wire payload as returned by the get_kpi_report_aggregates RPC. */
function aggPayload() {
  return {
    tb: [
      { account_number: '1930', debit: 12500, credit: 0 },
      { account_number: '2611', debit: 0, credit: 2500 },
      { account_number: '3001', debit: 0, credit: 10000 },
      { account_number: '5010', debit: 3000, credit: 0 },
    ],
    tb_ex_year_end: [
      { account_number: '1930', debit: 12500, credit: 0 },
      { account_number: '2611', debit: 0, credit: 2500 },
      { account_number: '3001', debit: 0, credit: 10000 },
      { account_number: '5010', debit: 3000, credit: 0 },
    ],
    ob: [],
    monthly: [
      { year: 2026, month: 1, income: 10000, expenses: 0 },
      { year: 2026, month: 2, income: 0, expenses: 3000 },
    ],
  }
}

const CHART = [
  { account_number: '1930', account_name: 'Företagskonto', account_class: 1 },
  { account_number: '3001', account_name: 'Försäljning 25%', account_class: 3 },
  { account_number: '5010', account_name: 'Lokalhyra', account_class: 5 },
]

/** get_paid_invoice_days: five invoices paid ten days after their date. */
const PAID_INVOICE_DAYS = { invoice_count: 5, total_days: 50 }

/** A row of get_kpi_supplier_invoices: the invoice with its supplier's name. */
function supplierRow(
  overrides: Partial<{
    supplier_id: string
    total: number
    total_sek: number | null
    currency: string
    exchange_rate: number | null
    supplier: { id: string; name: string }
  }> = {}
) {
  const { supplier, ...fields } = overrides
  return {
    supplier_id: overrides.supplier_id ?? 'sup-1',
    supplier_name: supplier?.name ?? 'Leverantören AB',
    total: 100,
    total_sek: null,
    currency: 'SEK',
    exchange_rate: null,
    ...fields,
  }
}

const SUPPLIER_ROWS = [
  supplierRow({ supplier_id: 'sup-1', total: 400, total_sek: 400 }),
  supplierRow({ supplier_id: 'sup-1', total: 100, total_sek: 100 }),
  supplierRow({
    supplier_id: 'sup-2',
    total: 200,
    total_sek: 200,
    supplier: { id: 'sup-2', name: 'Andra AB' },
  }),
]

/**
 * The realistic shape of an ordinary Swedish supplier invoice: currency SEK,
 * no exchange rate, and `total_sek` NULL because no conversion ever ran.
 */
const SEK_ONLY_ROWS = [
  supplierRow({ supplier_id: 'sup-1', total: 1250, supplier: { id: 'sup-1', name: 'Städbolaget AB' } }),
  supplierRow({ supplier_id: 'sup-1', total: 750.5, supplier: { id: 'sup-1', name: 'Städbolaget AB' } }),
  supplierRow({
    supplier_id: 'sup-2',
    total: 400,
    supplier: { id: 'sup-2', name: 'Kontorsvaror AB' },
  }),
]

/** Queue the six responses the hot path consumes after the fiscal period. */
function enqueueHotPath(supplierRows: unknown[]) {
  enqueue({ data: aggPayload() }) // rpc get_kpi_report_aggregates
  enqueue({ data: [] }) // rpc compute_prior_opening_balances
  enqueue({ data: CHART }) // chart_of_accounts
  enqueue({ data: null }) // extension_data prefs
  enqueue({ data: { invoice_count: 0, total_days: 0 } }) // rpc get_paid_invoice_days
  enqueue({ data: supplierRows }) // rpc get_kpi_supplier_invoices
}

function kpiRequest(searchParams: Record<string, string> = { period_id: 'period-1' }) {
  return createMockRequest('/api/reports/kpi', { searchParams })
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  authed()
  mockARLedger.mockResolvedValue({ total_outstanding: 1500, total_overdue: 500 } as never)
  mockSupplierLedger.mockResolvedValue({ total_outstanding: 800, total_overdue: 300 } as never)
  mockDataStatus.mockResolvedValue(DATA_STATUS)
})

describe('GET /api/reports/kpi', () => {
  it('returns 401 when not authenticated', async () => {
    unauthed()
    const res = await GET(kpiRequest(), noParams)
    expect(res.status).toBe(401)
    expect(supabase.rpc).not.toHaveBeenCalled()
    expect(mockDataStatus).not.toHaveBeenCalled()
  })

  it('returns 400 when period_id is missing', async () => {
    const res = await GET(kpiRequest({}), noParams)
    expect(res.status).toBe(400)
    expect(mockDataStatus).not.toHaveBeenCalled()
  })

  it('returns 404 for an unknown fiscal period', async () => {
    enqueue({ data: null, error: { code: 'PGRST116', message: 'no rows returned' } })
    const res = await GET(kpiRequest(), noParams)
    const { status, body } = await parseJsonResponse<Record<string, unknown>>(res)
    expect(status).toBe(404)
    expect(body).not.toHaveProperty('data_status')
  })

  it('returns 400 for a half-provided dimension pair', async () => {
    enqueue({ data: makePeriod() })
    const res = await GET(kpiRequest({ period_id: 'period-1', dim_no: '6' }), noParams)
    expect(res.status).toBe(400)
  })

  it('happy path: builds the full KPI report from one aggregate round trip', async () => {
    enqueue({ data: makePeriod() }) // fiscal_periods
    enqueue({ data: aggPayload() }) // rpc get_kpi_report_aggregates
    enqueue({ data: [{ account_number: '1930', debit: 5000, credit: 0 }] }) // rpc compute_prior_opening_balances
    enqueue({ data: CHART }) // chart_of_accounts
    enqueue({ data: null }) // extension_data prefs (no row)
    enqueue({ data: PAID_INVOICE_DAYS }) // rpc get_paid_invoice_days
    enqueue({ data: SUPPLIER_ROWS }) // rpc get_kpi_supplier_invoices

    const res = await GET(kpiRequest(), noParams)
    const { status, body } = await parseJsonResponse<{ data: KPIReport }>(res)

    expect(status).toBe(200)
    expect(body.data).toEqual({
      netResult: 7000,
      cashPosition: 17500, // 5000 IB + 12500 period debit on 1930
      outstandingReceivables: 1500,
      overdueReceivables: 500,
      outstandingPayables: 800,
      overduePayables: 300,
      vatLiability: 2500,
      totalRevenue: 10000,
      totalExpenses: 3000,
      grossMargin: 100,
      expenseRatio: 30,
      avgPaymentDays: 10,
      periodComplete: false,
      months: [
        { label: 'Jan', income: 10000, expenses: 0, net: 10000 },
        { label: 'Feb', income: 0, expenses: 3000, net: -3000 },
        { label: 'Mar', income: 0, expenses: 0, net: 0 },
      ],
      period: { start: '2026-01-01', end: '2026-03-31' },
      expenseComposition: { class4: 0, class5: 3000, class6: 0, class7: 0 },
      topExpenseAccounts: [
        { account_number: '5010', account_name: 'Lokalhyra', total: 3000 },
      ],
      topSuppliers: [
        { supplier_id: 'sup-1', supplier_name: 'Leverantören AB', total: 500 },
        { supplier_id: 'sup-2', supplier_name: 'Andra AB', total: 200 },
      ],
      topSuppliersUnconvertedFxCount: 0,
    })

    expect(supabase.rpc).toHaveBeenCalledWith('get_kpi_report_aggregates', {
      p_company_id: 'company-1',
      p_fiscal_period_id: 'period-1',
      p_ob_entry_id: null,
    })
    expect(supabase.rpc).toHaveBeenCalledWith('compute_prior_opening_balances', {
      p_company_id: 'company-1',
      p_period_start: '2026-01-01',
    })
    // The hot path must not touch the legacy line-scanning generators.
    expect(mockTrialBalance).not.toHaveBeenCalled()
    expect(mockIncomeStatement).not.toHaveBeenCalled()
    expect(mockMonthlyBreakdown).not.toHaveBeenCalled()
  })

  it('returns the data status beside the report: unbooked bank rows and the feed\'s last sync over the period', async () => {
    enqueue({ data: makePeriod() })
    enqueueHotPath(SUPPLIER_ROWS)

    const res = await GET(kpiRequest(), noParams)
    const { status, body } = await parseJsonResponse<{ data: KPIReport; data_status: ReportDataStatus }>(res)

    expect(status).toBe(200)
    expect(body.data.netResult).toBe(7000)
    expect(body.data_status).toEqual(DATA_STATUS)
    // The fiscal period decides the range, same call as the MCP tool makes.
    expect(mockDataStatus).toHaveBeenCalledWith(supabase, 'company-1', { periodId: 'period-1' })
  })

  it('stays company-wide under a dimension filter: the status gets the period, never the dimension', async () => {
    enqueue({ data: makePeriod() })
    mockTrialBalance.mockResolvedValue({ rows: [] } as never)
    mockIncomeStatement.mockResolvedValue({ net_result: 0, total_revenue: 0, total_expenses: 0 } as never)
    mockMonthlyBreakdown.mockResolvedValue({ months: [] } as never)
    enqueue({ data: null }) // extension_data prefs
    enqueue({ data: { invoice_count: 0, total_days: 0 } }) // rpc get_paid_invoice_days
    enqueue({ data: [] }) // rpc get_kpi_supplier_invoices

    await GET(kpiRequest({ period_id: 'period-1', dim_no: '6', dim_code: 'P001' }), noParams)

    expect(mockDataStatus).toHaveBeenCalledTimes(1)
    expect(mockDataStatus).toHaveBeenCalledWith(supabase, 'company-1', { periodId: 'period-1' })
  })

  it('still answers with the report when the data status could not be read', async () => {
    mockDataStatus.mockResolvedValue({ unavailable: true, reason: 'bank connection read failed' })
    enqueue({ data: makePeriod() })
    enqueueHotPath(SUPPLIER_ROWS)

    const res = await GET(kpiRequest(), noParams)
    const { status, body } = await parseJsonResponse<{ data: KPIReport; data_status: unknown }>(res)

    expect(status).toBe(200)
    expect(body.data.netResult).toBe(7000)
    expect(body.data_status).toEqual({ unavailable: true, reason: 'bank connection read failed' })
  })

  it('reads the same account overrides, as-of receivables and period payments as the MCP tool', async () => {
    enqueue({ data: makePeriod() }) // fiscal_periods
    enqueue({ data: aggPayload() }) // rpc get_kpi_report_aggregates
    enqueue({ data: [] }) // rpc compute_prior_opening_balances
    enqueue({ data: CHART }) // chart_of_accounts
    enqueue({ data: { value: { accountOverrides: { cashPosition: ['1940'] } } } }) // prefs
    enqueue({ data: PAID_INVOICE_DAYS }) // rpc get_paid_invoice_days
    enqueue({ data: [] }) // rpc get_kpi_supplier_invoices

    const res = await GET(kpiRequest(), noParams)
    const { status, body } = await parseJsonResponse<{ data: KPIReport }>(res)

    expect(status).toBe(200)
    // Override points at 1940, which carries no balance: 1930's 12500 is excluded.
    expect(body.data.cashPosition).toBe(0)
    // The period (2026-01-01..03-31) has ended: receivables as they stood then.
    expect(mockARLedger).toHaveBeenCalledWith(supabase, 'company-1', '2026-03-31')
    // The payables on the same date, and a failed read is an error, never 0 kr.
    expect(mockSupplierLedger).toHaveBeenCalledWith(supabase, 'company-1', '2026-03-31', { strict: true })
  })

  it('skips the prior-balance RPC when the period has an opening balance entry', async () => {
    enqueue({ data: makePeriod({ opening_balance_entry_id: 'ob-1' }) }) // fiscal_periods
    enqueue({
      data: {
        ...aggPayload(),
        ob: [
          { account_number: '1930', debit: 5000, credit: 0 },
          { account_number: '2081', debit: 0, credit: 5000 },
        ],
      },
    }) // rpc get_kpi_report_aggregates (no prior RPC follows)
    enqueue({ data: CHART }) // chart_of_accounts
    enqueue({ data: null }) // extension_data prefs
    enqueue({ data: { invoice_count: 0, total_days: 0 } }) // rpc get_paid_invoice_days
    enqueue({ data: [] }) // rpc get_kpi_supplier_invoices

    const res = await GET(kpiRequest(), noParams)
    const { status, body } = await parseJsonResponse<{ data: KPIReport }>(res)

    expect(status).toBe(200)
    expect(body.data.cashPosition).toBe(17500) // OB 5000 + period 12500 on 1930
    expect(supabase.rpc).not.toHaveBeenCalledWith('compute_prior_opening_balances', expect.anything())
    expect(supabase.rpc).toHaveBeenCalledWith('get_kpi_report_aggregates', {
      p_company_id: 'company-1',
      p_fiscal_period_id: 'period-1',
      p_ob_entry_id: 'ob-1',
    })
  })

  it('dimension-filtered path still uses the legacy generators and never the aggregates RPC', async () => {
    enqueue({ data: makePeriod() }) // fiscal_periods
    enqueue({ data: null }) // extension_data prefs
    enqueue({ data: { invoice_count: 0, total_days: 0 } }) // rpc get_paid_invoice_days
    enqueue({ data: [] }) // rpc get_kpi_supplier_invoices

    mockIncomeStatement.mockResolvedValue({
      revenue_sections: [],
      total_revenue: 0,
      expense_sections: [],
      total_expenses: 0,
      financial_sections: [],
      total_financial: 0,
      net_result: 0,
      period: { start: '', end: '' },
    })
    mockTrialBalance.mockResolvedValue({
      rows: [],
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    })
    mockMonthlyBreakdown.mockResolvedValue({ months: [] })

    const res = await GET(
      kpiRequest({ period_id: 'period-1', dim_no: '6', dim_code: 'P001' }),
      noParams
    )
    expect(res.status).toBe(200)

    const dimensions = { '6': 'P001' }
    expect(mockIncomeStatement).toHaveBeenCalledWith(supabase, 'company-1', 'period-1', {
      dimensions,
    })
    expect(mockMonthlyBreakdown).toHaveBeenCalledWith(supabase, 'company-1', 'period-1', {
      dimensions,
    })
    // Unfiltered TB for balance-side KPIs + dimension-scoped TB for the
    // expense composition.
    expect(mockTrialBalance).toHaveBeenCalledTimes(2)
    expect(mockTrialBalance).toHaveBeenNthCalledWith(1, supabase, 'company-1', 'period-1', {
      closingEntry: 'include',
    })
    expect(mockTrialBalance).toHaveBeenNthCalledWith(2, supabase, 'company-1', 'period-1', {
      closingEntry: 'include',
      dimensions,
    })
    expect(supabase.rpc).not.toHaveBeenCalledWith('get_kpi_report_aggregates', expect.anything())
    // Payables are a balance-side figure: company-wide, never the dimension's.
    expect(mockSupplierLedger).toHaveBeenCalledWith(supabase, 'company-1', '2026-03-31', { strict: true })
  })

  it('sums several values of one dimension: the filtered generators get every code', async () => {
    enqueue({ data: makePeriod() }) // fiscal_periods
    enqueue({ data: null }) // extension_data prefs
    enqueue({ data: { invoice_count: 0, total_days: 0 } }) // rpc get_paid_invoice_days
    enqueue({ data: [] }) // rpc get_kpi_supplier_invoices

    mockIncomeStatement.mockResolvedValue({
      revenue_sections: [],
      total_revenue: 0,
      expense_sections: [],
      total_expenses: 0,
      financial_sections: [],
      total_financial: 0,
      net_result: 0,
      period: { start: '', end: '' },
    })
    mockTrialBalance.mockResolvedValue({ rows: [], totalDebit: 0, totalCredit: 0, isBalanced: true })
    mockMonthlyBreakdown.mockResolvedValue({ months: [] })

    const res = await GET(
      createMockRequest('/api/reports/kpi?period_id=period-1&dim_no=1&dim_code=F1&dim_code=F2'),
      noParams,
    )
    expect(res.status).toBe(200)

    const dimensions = { '1': ['F1', 'F2'] }
    expect(mockIncomeStatement).toHaveBeenCalledWith(supabase, 'company-1', 'period-1', { dimensions })
    expect(mockMonthlyBreakdown).toHaveBeenCalledWith(supabase, 'company-1', 'period-1', { dimensions })
    expect(mockTrialBalance).toHaveBeenNthCalledWith(2, supabase, 'company-1', 'period-1', {
      closingEntry: 'include',
      dimensions,
    })
  })

  it('populates Största leverantörer for a SEK-only company whose total_sek is NULL', async () => {
    // Headline regression: total_sek is only written when a conversion runs,
    // so an ordinary Swedish supplier invoice has it NULL. Reading total_sek
    // alone left the panel permanently empty for these companies.
    enqueue({ data: makePeriod() }) // fiscal_periods
    enqueueHotPath(SEK_ONLY_ROWS)

    const res = await GET(kpiRequest(), noParams)
    const { status, body } = await parseJsonResponse<{ data: KPIReport }>(res)

    expect(status).toBe(200)
    expect(body.data.topSuppliers).toEqual([
      { supplier_id: 'sup-1', supplier_name: 'Städbolaget AB', total: 2000.5 },
      { supplier_id: 'sup-2', supplier_name: 'Kontorsvaror AB', total: 400 },
    ])
    expect(body.data.topSuppliersUnconvertedFxCount).toBe(0)
  })

  it('aggregates a mixed SEK/EUR company in SEK', async () => {
    enqueue({ data: makePeriod() }) // fiscal_periods
    enqueueHotPath([
      // SEK invoice: total is the SEK total, exactly.
      supplierRow({ supplier_id: 'sup-1', total: 1000, supplier: { id: 'sup-1', name: 'Svensk Lev AB' } }),
      // EUR invoice with a rate: converted at 100 * 11.4567 = 1145.67.
      supplierRow({
        supplier_id: 'sup-1',
        total: 100,
        currency: 'EUR',
        exchange_rate: 11.4567,
        supplier: { id: 'sup-1', name: 'Svensk Lev AB' },
      }),
      // EUR invoice with a stored SEK total: that value wins.
      supplierRow({
        supplier_id: 'sup-2',
        total: 200,
        total_sek: 2300,
        currency: 'EUR',
        exchange_rate: 11.5,
        supplier: { id: 'sup-2', name: 'Euro Supplier GmbH' },
      }),
    ])

    const res = await GET(kpiRequest(), noParams)
    const { status, body } = await parseJsonResponse<{ data: KPIReport }>(res)

    expect(status).toBe(200)
    expect(body.data.topSuppliers).toEqual([
      { supplier_id: 'sup-2', supplier_name: 'Euro Supplier GmbH', total: 2300 },
      { supplier_id: 'sup-1', supplier_name: 'Svensk Lev AB', total: 2145.67 },
    ])
    expect(body.data.topSuppliersUnconvertedFxCount).toBe(0)
  })

  it('reports an unconvertible FX invoice instead of silently dropping it', async () => {
    enqueue({ data: makePeriod() }) // fiscal_periods
    enqueueHotPath([
      supplierRow({ supplier_id: 'sup-1', total: 1000, supplier: { id: 'sup-1', name: 'Svensk Lev AB' } }),
      // USD, no rate and no SEK total: cannot be expressed in SEK.
      supplierRow({
        supplier_id: 'sup-2',
        total: 500,
        currency: 'USD',
        supplier: { id: 'sup-2', name: 'US Vendor Inc' },
      }),
    ])

    const res = await GET(kpiRequest(), noParams)
    const { status, body } = await parseJsonResponse<{ data: KPIReport }>(res)

    expect(status).toBe(200)
    // The raw 500 USD is neither added as SEK nor hidden: it is counted.
    expect(body.data.topSuppliers).toEqual([
      { supplier_id: 'sup-1', supplier_name: 'Svensk Lev AB', total: 1000 },
    ])
    expect(body.data.topSuppliersUnconvertedFxCount).toBe(1)
  })

  it('returns 500 rather than 0 kr payables when the supplier ledger cannot be read', async () => {
    enqueue({ data: makePeriod() }) // fiscal_periods
    enqueueHotPath([])
    mockSupplierLedger.mockRejectedValueOnce(new Error('supplier ledger read failed'))

    const res = await GET(kpiRequest(), noParams)
    expect(res.status).toBe(500)
  })

  it('returns 500 when the aggregates RPC fails', async () => {
    enqueue({ data: makePeriod() }) // fiscal_periods
    enqueue({ data: null, error: { message: 'connection reset' } }) // rpc get_kpi_report_aggregates

    const res = await GET(kpiRequest(), noParams)
    expect(res.status).toBe(500)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error).toBeDefined()
  })
})
