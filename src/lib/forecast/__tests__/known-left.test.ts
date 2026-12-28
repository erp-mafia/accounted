/**
 * Hem's line of what is left after the known payments: the bank balance the
 * forecast starts from, less the forecast's own known outgoing payments
 * through the end of next month. The loaders are replaced; the forecast's
 * rules run for real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupplierLedgerReport } from '@/lib/reports/supplier-ledger'
import type { CashFlow, ForecastOpening } from '../types'

const loaders = vi.hoisted(() => ({
  loadOpening: vi.fn(),
  loadPaymentOrders: vi.fn(),
  loadReceivablesReport: vi.fn(),
  loadPayablesReport: vi.fn(),
  loadSalaryInputs: vi.fn(),
  loadTaxInputs: vi.fn(),
  loadRecurringSchedules: vi.fn(),
  loadOpenForecastRows: vi.fn(),
}))

vi.mock('../adapters/opening', async (orig) => ({ ...(await orig<object>()), loadOpening: loaders.loadOpening }))
vi.mock('../adapters/payment-orders', async (orig) => ({ ...(await orig<object>()), loadPaymentOrders: loaders.loadPaymentOrders }))
vi.mock('../adapters/invoices', async (orig) => ({
  ...(await orig<object>()),
  loadReceivablesReport: loaders.loadReceivablesReport,
  loadPayablesReport: loaders.loadPayablesReport,
}))
vi.mock('../adapters/salary', async (orig) => ({ ...(await orig<object>()), loadSalaryInputs: loaders.loadSalaryInputs }))
vi.mock('../adapters/tax', async (orig) => ({ ...(await orig<object>()), loadTaxInputs: loaders.loadTaxInputs }))
vi.mock('../adapters/recurring', async (orig) => ({ ...(await orig<object>()), loadRecurringSchedules: loaders.loadRecurringSchedules }))
vi.mock('../adapters/forecast-rows', async (orig) => ({ ...(await orig<object>()), loadOpenForecastRows: loaders.loadOpenForecastRows }))

import { buildCashForecast } from '../build'
import { isKnownPayment, knownPaymentsThrough, leftAfterKnownPayments, loadLeftAfterKnownPayments } from '../known-left'

const TODAY = '2026-11-30'
const WINDOW = { today: TODAY, end: '2026-12-31' }
const supabase = {} as never

function flow(overrides: Partial<CashFlow>): CashFlow {
  return {
    date: '2026-12-14',
    direction: 'out',
    amount: 1000,
    kind: 'known',
    source: 'supplier_invoice',
    estimate: false,
    counterparty: null,
    reference: null,
    ref: null,
    confidence: null,
    ...overrides,
  }
}

const bankOpening = (amount: number, overrides: Partial<ForecastOpening> = {}): ForecastOpening => ({
  amount,
  source: 'bank',
  as_of: '2026-11-30T05:00:00Z',
  age_days: 0,
  accounts: [],
  ...overrides,
})

describe('knownPaymentsThrough', () => {
  it('is the last day of the month after today', () => {
    expect(knownPaymentsThrough('2026-11-30')).toBe('2026-12-31')
    expect(knownPaymentsThrough('2026-12-01')).toBe('2027-01-31')
    expect(knownPaymentsThrough('2027-01-15')).toBe('2027-02-28')
    expect(knownPaymentsThrough('2028-01-31')).toBe('2028-02-29')
  })
})

describe('isKnownPayment', () => {
  it('is money out that a document or register states, at an amount that is not estimated', () => {
    expect(isKnownPayment({ direction: 'out', kind: 'known', estimate: false })).toBe(true)
    expect(isKnownPayment({ direction: 'in', kind: 'known', estimate: false })).toBe(false)
    expect(isKnownPayment({ direction: 'out', kind: 'derived', estimate: false })).toBe(false)
    expect(isKnownPayment({ direction: 'out', kind: 'forecast', estimate: false })).toBe(false)
    // A draft salary run: the document exists, its amount is not settled.
    expect(isKnownPayment({ direction: 'out', kind: 'known', estimate: true })).toBe(false)
  })
})

describe('leftAfterKnownPayments', () => {
  it('takes the VAT of ended periods, the open supplier invoices (overdue ones too) and the taxes from the bank balance', () => {
    const left = leftAfterKnownPayments({
      window: WINDOW,
      opening: bankOpening(182400),
      flows: [
        flow({ source: 'vat', amount: 34100, date: '2026-12-14', reference: '2026-10' }),
        flow({ source: 'supplier_invoice', amount: 20000, date: '2026-12-05' }),
        flow({ source: 'supplier_invoice', amount: 15000, date: '2026-12-20' }),
        flow({ source: 'supplier_invoice', amount: 5230, date: '2026-12-28' }),
        flow({ source: 'f_skatt', amount: 5000, date: '2026-12-14' }),
        flow({ source: 'agi', amount: 1870, date: '2026-12-14' }),
        // Not known: the running VAT period, a month without a run, a draft run, money in, a forecast row.
        flow({ source: 'vat', kind: 'derived', estimate: true, amount: 18000, date: '2026-12-28', reference: '2026-11' }),
        flow({ source: 'salary_estimate', kind: 'derived', estimate: true, amount: 30000, date: '2026-12-25' }),
        flow({ source: 'salary_run', kind: 'known', estimate: true, amount: 28000, date: '2026-12-25' }),
        flow({ source: 'customer_invoice', direction: 'in', amount: 50000, date: '2026-12-10' }),
        flow({ source: 'forecast_row', kind: 'forecast', direction: 'out', amount: 9000, date: '2026-12-10', confidence: 'likely' }),
      ],
      overduePayables: [{ amount: 5000 }],
      complete: true,
    })
    expect(left).toEqual({
      through: '2026-12-31',
      bank: { amount: 182400, source: 'bank', reported_on: '2026-11-30', stale: false, account_ids: [] },
      payments: [
        { group: 'vat', date: '2026-12-14', period: '2026-10', count: null, amount: 34100 },
        { group: 'supplier_invoices', date: null, period: null, count: 4, amount: 45230 },
        { group: 'tax', date: '2026-12-14', period: null, count: null, amount: 6870 },
      ],
      steps: [
        { date: '2026-11-30', group: 'supplier_invoices', amount: 5000 },
        { date: '2026-12-05', group: 'supplier_invoices', amount: 20000 },
        { date: '2026-12-14', group: 'vat', amount: 34100 },
        { date: '2026-12-14', group: 'tax', amount: 6870 },
        { date: '2026-12-20', group: 'supplier_invoices', amount: 15000 },
        { date: '2026-12-28', group: 'supplier_invoices', amount: 5230 },
      ],
      left: 96200,
    })
  })

  it('gives taxes and salaries a row per day, and counts the payment queue as one row', () => {
    const left = leftAfterKnownPayments({
      window: { today: '2026-12-01', end: '2027-01-31' },
      opening: bankOpening(100000),
      flows: [
        flow({ source: 'f_skatt', amount: 5000, date: '2027-01-12' }),
        flow({ source: 'skattekonto', amount: 3000, date: '2026-12-01' }),
        flow({ source: 'f_skatt', amount: 5000, date: '2026-12-14' }),
        flow({ source: 'salary_run', amount: 30000, date: '2026-12-25' }),
        flow({ source: 'payment_order', amount: 4000, date: '2026-12-03' }),
        flow({ source: 'payment_order', amount: 1500, date: '2026-12-10' }),
      ],
      overduePayables: [],
      complete: true,
    })
    expect(left?.payments).toEqual([
      { group: 'salary', date: '2026-12-25', period: null, count: null, amount: 30000 },
      { group: 'tax', date: '2026-12-01', period: null, count: null, amount: 3000 },
      { group: 'tax', date: '2026-12-14', period: null, count: null, amount: 5000 },
      { group: 'tax', date: '2027-01-12', period: null, count: null, amount: 5000 },
      { group: 'payment_orders', date: null, period: null, count: 2, amount: 5500 },
    ])
    expect(left?.left).toBe(51500)
  })

  it('names the accounts the banks reported on', () => {
    const left = leftAfterKnownPayments({
      window: WINDOW,
      opening: bankOpening(5000, { accounts: [{ cash_account_id: 'ca-1', ledger_account: '1930', name: 'Företagskonto', balance: 5000, balance_updated_at: null }] }),
      flows: [],
      overduePayables: [],
      complete: true,
    })
    expect(left).toMatchObject({ bank: { account_ids: ['ca-1'] }, steps: [] })
  })

  it('gives each VAT period its own row, also when two fall due the same day', () => {
    const left = leftAfterKnownPayments({
      window: WINDOW,
      opening: bankOpening(100000),
      flows: [
        flow({ source: 'vat', amount: 9000, date: '2026-12-14', reference: '2026-10' }),
        flow({ source: 'vat', amount: 2000, date: '2026-12-14', reference: '2026-Q3' }),
      ],
      overduePayables: [],
      complete: true,
    })
    expect(left?.payments.map((p) => [p.period, p.date, p.amount])).toEqual([
      ['2026-10', '2026-12-14', 9000],
      ['2026-Q3', '2026-12-14', 2000],
    ])
  })

  it('goes below zero when the known payments are more than the bank holds', () => {
    const left = leftAfterKnownPayments({
      window: WINDOW,
      opening: bankOpening(10000.5),
      flows: [flow({ source: 'supplier_invoice', amount: 15000.25 })],
      overduePayables: [],
      complete: true,
    })
    expect(left?.left).toBe(-4999.75)
  })

  it('answers the bank balance itself when nothing known is due', () => {
    const left = leftAfterKnownPayments({ window: WINDOW, opening: bankOpening(5000), flows: [], overduePayables: [], complete: true })
    expect(left).toMatchObject({ payments: [], left: 5000 })
  })

  it('counts nothing outside today through the last day', () => {
    const left = leftAfterKnownPayments({
      window: WINDOW,
      opening: bankOpening(5000),
      flows: [flow({ date: '2027-01-01' }), flow({ date: '2026-11-29' }), flow({ amount: 0 })],
      overduePayables: [],
      complete: true,
    })
    expect(left).toMatchObject({ payments: [], left: 5000 })
  })

  it('says when the bank balance is old, and starts from the booked balance when no bank reports one', () => {
    const stale = leftAfterKnownPayments({
      window: WINDOW,
      opening: bankOpening(5000, { as_of: '2026-11-20T23:30:00Z', age_days: 9 }),
      flows: [],
      overduePayables: [],
      complete: true,
    })
    // Half past eleven at night UTC is the next day in Stockholm.
    expect(stale?.bank).toEqual({ amount: 5000, source: 'bank', reported_on: '2026-11-21', stale: true, account_ids: [] })

    const booked = leftAfterKnownPayments({
      window: WINDOW,
      opening: { amount: 25000, source: 'booked', as_of: TODAY, age_days: 0, accounts: [] },
      flows: [flow({ amount: 1000 })],
      overduePayables: [],
      complete: true,
    })
    expect(booked).toMatchObject({ bank: { amount: 25000, source: 'booked', reported_on: null, stale: false }, left: 24000 })
  })

  it('answers nothing without a balance to start from, or when a source could not be read', () => {
    const base = { window: WINDOW, flows: [flow({})], overduePayables: [], complete: true }
    expect(leftAfterKnownPayments({ ...base, opening: { amount: 0, source: 'unknown', as_of: null, age_days: null, accounts: [] } })).toBeNull()
    // No bank reports a balance and the books hold nothing on a bank account.
    expect(leftAfterKnownPayments({ ...base, opening: { amount: 0, source: 'booked', as_of: TODAY, age_days: 0, accounts: [] } })).toBeNull()
    expect(leftAfterKnownPayments({ ...base, opening: bankOpening(5000), complete: false })).toBeNull()
    // A bank that reports zero is a balance.
    expect(leftAfterKnownPayments({ ...base, opening: bankOpening(0) })).toMatchObject({ left: -1000 })
  })
})

const emptyLedger = { entries: [], total_outstanding: 0, total_current: 0, total_overdue: 0, unpaid_count: 0, unconverted_fx_count: 0 }

function payables(invoices: Array<{ id: string; due: string; amount: number }>): SupplierLedgerReport {
  return {
    ...emptyLedger,
    entries: [
      {
        supplier_id: 's1',
        supplier_name: 'Leverantören AB',
        current: 0,
        days_1_30: 0,
        days_31_60: 0,
        days_61_90: 0,
        days_90_plus: 0,
        total_outstanding: 0,
        invoices: invoices.map((i) => ({
          supplier_invoice_id: i.id,
          supplier_invoice_number: `L-${i.id}`,
          arrival_number: 1,
          invoice_date: '2026-11-01',
          due_date: i.due,
          currency: 'SEK',
          outstanding: i.amount,
          outstanding_sek: i.amount,
          days_overdue: 0,
        })),
      },
    ],
  } as SupplierLedgerReport
}

describe('loadLeftAfterKnownPayments', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    loaders.loadOpening.mockResolvedValue({ opening: bankOpening(200000), caveats: [], balanceTimes: new Map([['ca-1', '2026-11-30T05:00:00Z']]) })
    loaders.loadPaymentOrders.mockResolvedValue([
      {
        id: 'po-1', purpose: 'supplier_invoice', status: 'approved', amount: 4000, currency: 'SEK', requested_execution_date: '2026-12-02',
        supplier_invoice_id: 'si-1', salary_run_id: null, cash_account_id: 'ca-1', payee_name: 'Leverantören AB', reference: 'L-si-1',
        executed_at: null, matched_at: null, signing: null,
      },
    ])
    loaders.loadReceivablesReport.mockResolvedValue(emptyLedger)
    loaders.loadPayablesReport.mockResolvedValue(
      payables([
        // Paid by the order above: counted once, in the queue.
        { id: 'si-1', due: '2026-12-05', amount: 4000 },
        { id: 'si-2', due: '2026-12-20', amount: 12000 },
        { id: 'si-3', due: '2026-11-20', amount: 3000 },
        // After the last day counted.
        { id: 'si-4', due: '2027-01-10', amount: 7000 },
      ]),
    )
    loaders.loadSalaryInputs.mockResolvedValue({
      runs: [{ id: 'run-12', period_year: 2026, period_month: 12, payment_date: '2026-12-25', status: 'approved', total_net: 30000, total_tax: 12000, total_avgifter: 13196, is_correction: false }],
      basisRun: null, employees: [], payDay: 25, avgifterRate: null, caveats: [],
    })
    loaders.loadTaxInputs.mockResolvedValue({
      synced: false, saldo: 0, snapshotFetchedAtMs: null, upcoming: [], fSkattMonthly: 5000, fSkattDueDates: ['2026-12-14'],
      vat: [
        // Ended, not filed yet: owed at its books.
        { period: '2026-09', due_date: '2026-12-01', declared: 8000, filed: false, open: false },
        { period: '2026-10', due_date: '2026-12-14', declared: 34100, filed: true, open: false },
        // Still running: the books so far, not counted.
        { period: '2026-11', due_date: '2026-12-28', declared: 5000, filed: false, open: true },
      ],
      // November's AGI, from the run, not filed yet: worked out, not known.
      agi: [{ month: '2026-11', due_date: '2026-12-14', declared: null, filed: false, paid: false }],
      caveats: [],
    })
    loaders.loadRecurringSchedules.mockResolvedValue({ schedules: [], vatRegistered: true })
    loaders.loadOpenForecastRows.mockResolvedValue({ rows: [], pastOpenRows: 0 })
  })

  it('reads only what the known payments need, through the end of next month, and leaves the running VAT period unread', async () => {
    await loadLeftAfterKnownPayments(supabase, 'company-1', TODAY)
    expect(loaders.loadReceivablesReport).not.toHaveBeenCalled()
    expect(loaders.loadRecurringSchedules).not.toHaveBeenCalled()
    expect(loaders.loadOpenForecastRows).not.toHaveBeenCalled()
    expect(loaders.loadTaxInputs).toHaveBeenCalledWith(supabase, 'company-1', WINDOW, expect.any(Function), { endedVatOnly: true })
    expect(loaders.loadSalaryInputs).toHaveBeenCalledWith(supabase, 'company-1', WINDOW)
  })

  it('counts each known payment the way the forecast does', async () => {
    const left = await loadLeftAfterKnownPayments(supabase, 'company-1', TODAY)
    expect(left).toEqual({
      through: '2026-12-31',
      bank: { amount: 200000, source: 'bank', reported_on: '2026-11-30', stale: false, account_ids: [] },
      payments: [
        { group: 'vat', date: '2026-12-01', period: '2026-09', count: null, amount: 8000 },
        { group: 'vat', date: '2026-12-14', period: '2026-10', count: null, amount: 34100 },
        { group: 'supplier_invoices', date: null, period: null, count: 2, amount: 15000 },
        { group: 'salary', date: '2026-12-25', period: null, count: null, amount: 30000 },
        { group: 'tax', date: '2026-12-14', period: null, count: null, amount: 5000 },
        { group: 'payment_orders', date: null, period: null, count: 1, amount: 4000 },
      ],
      steps: [
        { date: '2026-11-30', group: 'supplier_invoices', amount: 3000 },
        { date: '2026-12-01', group: 'vat', amount: 8000 },
        { date: '2026-12-02', group: 'payment_orders', amount: 4000 },
        { date: '2026-12-14', group: 'vat', amount: 34100 },
        { date: '2026-12-14', group: 'tax', amount: 5000 },
        { date: '2026-12-20', group: 'supplier_invoices', amount: 12000 },
        { date: '2026-12-25', group: 'salary', amount: 30000 },
      ],
      left: 103900,
    })

    // The same payments the Likviditetsprognos projects as known, over the same days, plus the overdue invoice it lists apart.
    const forecast = await buildCashForecast(supabase, 'company-1', { today: TODAY })
    const known = forecast.flows.filter((f) => isKnownPayment(f) && f.date <= '2026-12-31').reduce((sum, f) => sum + f.amount, 0)
    expect(left!.bank.amount - left!.left).toBe(known + forecast.overdue.payables.total)
  })

  it('answers nothing when a source could not be read', async () => {
    loaders.loadPayablesReport.mockRejectedValue(new Error('timeout'))
    expect(await loadLeftAfterKnownPayments(supabase, 'company-1', TODAY)).toBeNull()
  })
})
