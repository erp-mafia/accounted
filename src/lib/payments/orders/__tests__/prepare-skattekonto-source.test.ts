/**
 * A bank payment in to the skattekonto named from a filed declaration
 * (prepareSkattekontoPaymentOrder with a source): the momsdeklaration's ruta 49
 * or the AGI's skatt + avgifter, the banking day before its due date, the
 * company OCR from the skattekonto module, the synced saldo shown and never
 * netted, and the same doors closed as for any bank payment.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  hasCapability: vi.fn().mockResolvedValue(true),
}))
import { createTableMockSupabase } from '@/tests/helpers'
import {
  registerPaymentInitiationProvider,
  resetPaymentInitiationProviders,
  type PaymentInitiationProvider,
} from '@/lib/payments/initiation/provider'
import type { OperationContext } from '@/lib/operations/types'
import { generateSkattekontoOcr } from '@/lib/skatteverket/skattekonto-ocr'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
const vat = vi.hoisted(() => ({ computeVatDeclaration: vi.fn(), vatPeriodDeadline: vi.fn() }))
vi.mock('@/lib/reports/vat-declaration', () => ({ computeVatDeclaration: vat.computeVatDeclaration }))
vi.mock('@/lib/vat/filing-record-store', () => ({ vatPeriodDeadline: vat.vatPeriodDeadline }))

import { prepareSkattekontoPaymentOrder } from '../prepare-skattekonto'

const COMPANY = 'company-1'
// A Friday; Q3 2026 moms and the October AGI are due Thursday 2026-11-12.
const TODAY = '2026-10-16'
const DUE = '2026-11-12'
const ORG_NUMBER = '554466-8808'

const ACCOUNT = {
  id: 'acct-1',
  iban: 'SE3550000000054910000003',
  currency: 'SEK',
  name: 'Företagskonto',
  enabled: true,
  bank_connection: { bank_name: 'SEB', affiliated_aspsp_id: null, psu_type: 'business' },
}

const provider = { id: 'open_payments', isAvailableFor: () => true } as unknown as PaymentInitiationProvider

type Chain = Array<{ method: string; args: unknown[] }>

/**
 * payment_orders by what the chain asks: the open order of the day, or the
 * earlier payments to the skattekonto that may already pay the declaration
 * (made since its period), kept by the read's own filters as the database would.
 */
function paymentOrders(open: Array<{ id: string; status: string; amount?: number; batch_id?: string | null }>, earlier: Array<Record<string, unknown>> = []) {
  return (calls: Chain) => {
    const select = calls.find((c) => c.method === 'select')?.args[0]
    if (select === 'id, status, amount, batch_id') return { data: open }
    if (calls.some((c) => c.method === 'gte' && c.args[0] === 'created_at')) return { data: earlier.filter((row) => keptBy(calls, row)) }
    return { data: [] }
  }
}

/** Whether a row passes the chain's eq, in and gte filters on the columns it carries. */
function keptBy(calls: Chain, row: Record<string, unknown>): boolean {
  return calls.every(({ method, args }) => {
    const [column, value] = args as [string, unknown]
    if (!(column in row)) return true
    if (method === 'eq') return row[column] === value
    if (method === 'in') return (value as unknown[]).includes(row[column])
    if (method === 'gte') return String(row[column]) >= String(value)
    return true
  })
}

/** company_settings answers the sandbox check and the AGI's VAT size. */
function companySettings(calls: Chain) {
  const select = String(calls.find((c) => c.method === 'select')?.args[0] ?? '')
  if (select.includes('vat_taxable_base_over_40m')) return { data: { vat_registered: true, vat_taxable_base_over_40m: false } }
  return { data: { is_sandbox: false } }
}

const snapshot = (saldoSkatteverket: number) => ({
  data: { value: { saldo: { saldoSkatteverket }, fetchedAt: Date.parse('2026-10-15T06:00:00Z') } },
})

const CREATED = { id: 'order-1', purpose: 'skattekonto', status: 'draft', amount: 77404 }
const VAT_Q3 = { kind: 'vat_declaration', periodType: 'quarterly', year: 2026, period: 3 } as const

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

beforeEach(() => {
  vi.clearAllMocks()
  resetPaymentInitiationProviders()
  registerPaymentInitiationProvider(provider)
  db = createTableMockSupabase({
    cash_accounts: { data: ACCOUNT },
    companies: { data: { org_number: ORG_NUMBER, entity_type: 'aktiebolag' } },
    company_settings: companySettings,
    // A charge the synced skattekonto knows of: a declaration source never reads it.
    skattekonto_transactions: { data: [{ transaktionsdatum: DUE, forfallodatum: DUE, belopp_skatteverket: -90000 }] },
    extension_data: snapshot(5000),
    agi_declarations: { data: { status: 'submitted', total_tax: 18000, total_avgifter: 12568, tax_paid_at: null } },
    deadlines: { data: [] },
    payment_orders: paymentOrders([]),
    payment_order_events: { data: null },
    'rpc:create_skattekonto_payment_order': { data: { ok: true, order: CREATED } },
  })
  mock.supabase = db.supabase
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: 'user-1', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never }
  vat.computeVatDeclaration.mockResolvedValue({
    declaration: { rutor: { ruta10: 96755.6, ruta48: 19351.3 }, period: { start: '2026-07-01', end: '2026-09-30' } },
  })
  vat.vatPeriodDeadline.mockResolvedValue({ tax_period: '2026-Q3', due_date: DUE, filed: true })
})

function rpcArgs(): Record<string, unknown> {
  const [args] = db.findCall('rpc:create_skattekonto_payment_order', 'rpc') as [Record<string, unknown>]
  return args
}

describe('prepareSkattekontoPaymentOrder from a momsdeklaration', () => {
  // No AGI due the same day here: moms and AGI together are prepare-skattekonto-due-date.test.ts.
  beforeEach(() => db.setTable('agi_declarations', { data: null }))

  it('pays ruta 49 as filed, the banking day before the deadline, with the OCR from the skattekonto module', async () => {
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: VAT_Q3, today: TODAY })

    // 96 755 - 19 351 = 77 404: whole kronor per ruta, the saldo of 5 000 not netted.
    expect(rpcArgs()).toMatchObject({
      p_amount: 77404,
      p_requested_execution_date: '2026-11-11',
      p_reference: generateSkattekontoOcr(ORG_NUMBER, 'aktiebolag'),
    })
    expect(result).toMatchObject({
      ok: true,
      data: {
        order: CREATED,
        warnings: [],
        source: { kind: 'vat_declaration', tax_period: '2026-Q3', declared: 77404, due_date: DUE, filed: true, payable: 77404 },
        balance: { saldo: 5000, fetched_at: '2026-10-15T06:00:00.000Z' },
      },
    })
    // The next charge on the synced skattekonto is not what a declaration pays.
    expect(db.findCall('skattekonto_transactions', 'select')).toBeUndefined()
  })

  it('answers the payment on a dry run with the declaration and the saldo, and writes nothing', async () => {
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: VAT_Q3, today: TODAY, dryRun: true })

    expect(result).toMatchObject({
      ok: true,
      dryRun: true,
      preview: {
        amount: 77404,
        requested_execution_date: '2026-11-11',
        due: null,
        source: { kind: 'vat_declaration', declared: 77404, due_date: DUE },
        balance: { saldo: 5000 },
        payee: { type: 'bankgiro', label: 'BG 5050-1055', name: 'Skatteverket' },
      },
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()
    expect(db.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
  })

  it('refuses a declaration that asks for nothing, says why, and pays an amount the person enters', async () => {
    vat.computeVatDeclaration.mockResolvedValue({
      declaration: { rutor: { ruta10: 1000, ruta48: 4000 }, period: { start: '2026-07-01', end: '2026-09-30' } },
    })
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: VAT_Q3, today: TODAY })).toEqual({
      ok: false,
      code: 'SKATTEKONTO_PAYMENT_NOTHING_DUE',
      details: { reason: 'refund', declared: -3000, tax_period: '2026-Q3' },
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()

    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: VAT_Q3, amount: 2500, today: TODAY })
    expect(result.ok).toBe(true)
    expect(rpcArgs()).toMatchObject({ p_amount: 2500, p_requested_execution_date: '2026-11-11' })
  })

  it('refuses an amount of zero or less, whatever the declaration says', async () => {
    for (const amount of [0, -77404]) {
      expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: VAT_Q3, amount, today: TODAY })).toEqual({
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { field: 'amount', reason: 'not_positive' },
      })
    }
    expect(vat.computeVatDeclaration).not.toHaveBeenCalled()
  })

  it('warns when the declaration is not on record as filed, and when a payment of the same amount was executed since the period', async () => {
    vat.vatPeriodDeadline.mockResolvedValue({ tax_period: '2026-Q3', due_date: DUE, filed: false })
    db.setTable('payment_orders', paymentOrders([], [
      { id: 'paid-other', status: 'executed', amount: 1200, executed_at: '2026-10-05T09:00:00Z', created_at: '2026-10-04T09:00:00Z' },
      { id: 'paid-same', status: 'executed', amount: '77404.00', executed_at: '2026-10-06T09:00:00Z', created_at: '2026-10-05T09:00:00Z' },
    ]))

    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: VAT_Q3, today: TODAY })

    expect(result).toMatchObject({
      ok: true,
      data: {
        warnings: [
          { code: 'not_filed' },
          { code: 'possible_duplicate', payment_order_id: 'paid-same', executed_at: '2026-10-06T09:00:00Z' },
        ],
      },
    })
    // From the period's end, by the Swedish calendar day: midnight in Stockholm.
    expect(db.findCalls('payment_orders', 'gte')).toContainEqual(['created_at', '2026-09-29T22:00:00.000Z'])
  })

  it('is closed without a payment-capable bank connection, before the declaration is read', async () => {
    resetPaymentInitiationProviders()
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: VAT_Q3, today: TODAY })).toEqual({
      ok: false,
      code: 'PAYMENTS_UNAVAILABLE',
      details: { reason: 'no_provider' },
    })

    registerPaymentInitiationProvider(provider)
    db.setTable('cash_accounts', { data: { ...ACCOUNT, currency: 'EUR' } })
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: VAT_Q3, today: TODAY })).toEqual({
      ok: false,
      code: 'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE',
      details: { reason: 'not_sek' },
    })
    expect(vat.computeVatDeclaration).not.toHaveBeenCalled()
  })
})

describe('prepareSkattekontoPaymentOrder from an AGI', () => {
  it('pays avdragen skatt + arbetsgivaravgifter the banking day before the 12th', async () => {
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: { kind: 'agi', year: 2026, month: 10 }, today: TODAY })

    expect(rpcArgs()).toMatchObject({ p_amount: 30568, p_requested_execution_date: '2026-11-11' })
    expect(result).toMatchObject({ ok: true, data: { source: { kind: 'agi', tax_period: '2026-10', declared: 30568, filed: true } } })
  })

  it('warns late for a month whose due date has passed, and answers 404 for a month without an AGI', async () => {
    // September's AGI was due Monday 2026-10-12: the earliest day the bank takes is Monday 2026-10-19.
    const late = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: { kind: 'agi', year: 2026, month: 9 }, today: TODAY })
    expect(late).toMatchObject({ ok: true, data: { warnings: [{ code: 'late', due: '2026-10-12' }] } })
    expect(rpcArgs().p_requested_execution_date).toBe('2026-10-19')

    db.setTable('agi_declarations', { data: null })
    expect(
      await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: { kind: 'agi', year: 2026, month: 11 }, today: TODAY }),
    ).toEqual({ ok: false, code: 'SKATTEKONTO_PAYMENT_AGI_NOT_FOUND', details: { tax_period: '2026-11' } })
  })

  describe('an earlier payment of the same amount that has not gone out yet', () => {
    // November's AGI is due Saturday 12 December, so Monday the 14th: the
    // payment goes out on Friday the 11th unless the person picks a day.
    const AGI_NOV = { kind: 'agi', year: 2026, month: 11 } as const
    const NOV_TODAY = '2026-11-23'
    const order = (id: string, status: string, day: string, extra: Record<string, unknown> = {}) => ({
      id,
      status,
      amount: '30568.00',
      requested_execution_date: day,
      executed_at: null,
      created_at: '2026-11-23T08:44:29Z',
      ...extra,
    })

    it('warns when it waits unsigned for another day, as after a first attempt whose BankID never started', async () => {
      // The first attempt picked the due date itself; the company had to be
      // verified before its first payment, so the signing was refused and the
      // approved order stayed. The second attempt takes the default day.
      db.setTable('payment_orders', paymentOrders([], [order('first-try', 'approved', '2026-12-14')]))

      const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: AGI_NOV, today: NOV_TODAY, dryRun: true })

      expect(result).toMatchObject({
        ok: true,
        dryRun: true,
        preview: {
          amount: 30568,
          requested_execution_date: '2026-12-11',
          warnings: [
            {
              code: 'possible_duplicate',
              payment_order_id: 'first-try',
              status: 'approved',
              requested_execution_date: '2026-12-14',
              executed_at: null,
              pays_declaration: false,
            },
          ],
        },
      })
      expect(result).not.toHaveProperty('preview.merges_into')
    })

    it('warns when it waits unsigned on the same day, where the new amount would be added to it', async () => {
      db.setTable(
        'payment_orders',
        paymentOrders([{ id: 'first-try', status: 'approved', amount: 30568, batch_id: null }], [order('first-try', 'approved', '2026-12-11')]),
      )

      const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: AGI_NOV, today: NOV_TODAY, dryRun: true })

      expect(result).toMatchObject({
        ok: true,
        preview: {
          merges_into: { payment_order_id: 'first-try', amount: 30568, total: 61136 },
          warnings: [
            { code: 'possible_duplicate', payment_order_id: 'first-try', status: 'approved', requested_execution_date: '2026-12-11', pays_declaration: false },
          ],
        },
      })
    })

    it('says, once the amount was added to it, that the order is a draft again and pays nothing yet', async () => {
      db.setTable(
        'payment_orders',
        paymentOrders([{ id: 'first-try', status: 'approved', amount: 30568, batch_id: null }], [order('first-try', 'approved', '2026-12-11')]),
      )
      db.setTable('rpc:create_skattekonto_payment_order', {
        data: {
          ok: true,
          order: { id: 'first-try', purpose: 'skattekonto', status: 'draft', amount: 61136 },
          merged: { previous_amount: 30568, added_amount: 30568 },
        },
      })

      const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: AGI_NOV, today: NOV_TODAY })

      expect(result).toMatchObject({
        ok: true,
        data: {
          merged_into: { payment_order_id: 'first-try', status: 'draft', amount: 30568, total: 61136 },
          warnings: [{ code: 'possible_duplicate', payment_order_id: 'first-try', status: 'draft', pays_declaration: false }],
        },
      })
    })

    it('names every payment of the same amount, those the bank pays first', async () => {
      // A payment signed for the 10th, one executed (as an earlier month's of
      // the same sum may be), one left unsigned for the 14th, and one the bank
      // holds unsigned: that one never executes (status.ts) and is signed again
      // or cancelled like any unsigned payment.
      db.setTable(
        'payment_orders',
        paymentOrders([], [
          order('unsigned', 'approved', '2026-12-14'),
          order('paid', 'executed', '2026-11-11', { executed_at: '2026-11-11T09:00:00Z', created_at: '2026-11-05T09:00:00Z' }),
          order('signed', 'accepted', '2026-12-10'),
          order('at-bank-unsigned', 'submitted', '2026-12-09'),
        ]),
      )

      const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: AGI_NOV, today: NOV_TODAY, dryRun: true })

      expect(result).toMatchObject({
        ok: true,
        preview: {
          warnings: [
            { code: 'possible_duplicate', payment_order_id: 'signed', status: 'accepted', requested_execution_date: '2026-12-10', pays_declaration: true },
            { code: 'possible_duplicate', payment_order_id: 'paid', status: 'executed', executed_at: '2026-11-11T09:00:00Z', pays_declaration: true },
            { code: 'possible_duplicate', payment_order_id: 'unsigned', status: 'approved', pays_declaration: false },
            { code: 'possible_duplicate', payment_order_id: 'at-bank-unsigned', status: 'submitted', pays_declaration: false },
          ],
        },
      })
    })

    it('reads no order that ended unpaid, of another amount, or made before the period', async () => {
      db.setTable(
        'payment_orders',
        paymentOrders([], [
          order('cancelled', 'cancelled', '2026-12-14'),
          order('rejected', 'rejected', '2026-12-14'),
          order('failed', 'failed', '2026-12-14'),
          order('other-amount', 'approved', '2026-12-14', { amount: '30567.00' }),
          order('october', 'accepted', '2026-11-11', { created_at: '2026-10-30T09:00:00Z' }),
        ]),
      )

      const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: AGI_NOV, today: NOV_TODAY, dryRun: true })

      expect(result).toMatchObject({ ok: true, preview: { warnings: [] } })
    })
  })

  it('refuses a declaration holding one run while another live run is paid out in the month, and writes nothing (crm#1768)', async () => {
    db.setTable('agi_declarations', {
      data: { status: 'generated', total_tax: 18000, total_avgifter: 12568, tax_paid_at: null, salary_run_id: 'run-own' },
    })
    db.setTable('salary_runs', (calls: Chain) => {
      if (calls.find((c) => c.method === 'select')?.args[0] === 'id, corrects_run_id') return { data: { id: 'run-own', corrects_run_id: null } }
      return {
        data: [
          { id: 'run-own', status: 'booked', period_year: 2026, period_month: 10, payment_date: '2026-10-25', corrects_run_id: null },
          { id: 'run-other', status: 'booked', period_year: 2026, period_month: 9, payment_date: '2026-10-05', corrects_run_id: null },
        ],
      }
    })

    for (const dryRun of [false, true]) {
      const result = await prepareSkattekontoPaymentOrder(ctx, {
        cashAccountId: 'acct-1',
        source: { kind: 'agi', year: 2026, month: 10 },
        // An amount entered by hand does not make the declaration payable either.
        amount: 30568,
        today: TODAY,
        dryRun,
      })
      expect(result).toMatchObject({
        ok: false,
        code: 'AGI_PAYMENT_PERIOD_CONFLICT',
        details: { period: '2026-10', other_salary_run_id: 'run-other' },
      })
      if (result.ok) throw new Error('expected a refusal')
      expect(result.messageSv).toMatch(/^Lönekörningen för 2026-09 med utbetalning 2026-10-05 hör också till redovisningsperiod 2026-10\./)
    }
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()
    expect(db.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
  })

  it('pays a single-run month as before', async () => {
    db.setTable('agi_declarations', {
      data: { status: 'generated', total_tax: 18000, total_avgifter: 12568, tax_paid_at: null, salary_run_id: 'run-own' },
    })
    db.setTable('salary_runs', (calls: Chain) => {
      if (calls.find((c) => c.method === 'select')?.args[0] === 'id, corrects_run_id') return { data: { id: 'run-own', corrects_run_id: null } }
      return { data: [{ id: 'run-own', status: 'booked', period_year: 2026, period_month: 10, payment_date: '2026-10-25', corrects_run_id: null }] }
    })

    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: { kind: 'agi', year: 2026, month: 10 }, today: TODAY })

    expect(result).toMatchObject({ ok: true, data: { source: { kind: 'agi', declared: 30568, filed: false } } })
    expect(rpcArgs()).toMatchObject({ p_amount: 30568 })
  })

  it('refuses a month already marked paid unless the person enters an amount', async () => {
    db.setTable('agi_declarations', { data: { status: 'accepted', total_tax: 18000, total_avgifter: 12568, tax_paid_at: '2026-11-12T00:00:00Z' } })
    expect(
      await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: { kind: 'agi', year: 2026, month: 10 }, today: TODAY }),
    ).toMatchObject({ ok: false, code: 'SKATTEKONTO_PAYMENT_NOTHING_DUE', details: { reason: 'already_paid' } })
  })
})

describe('a payment the bank rows say is made already', () => {
  // Skatteverket's OCR number of the company, as the payment carries it.
  const OCR = generateSkattekontoOcr(ORG_NUMBER, 'aktiebolag')
  /** Paid in the online bank: exactly the AGI's 30 568 kr with the company's own OCR number. */
  const bankRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'tx-1', date: '2026-11-06', value_date: '2026-11-06', amount: -30568, currency: 'SEK', cash_account_id: 'acct-1',
    description: 'Bg-bet. via internet', original_description: null, reference: OCR, counterparty_iban: null,
    journal_entry_id: null, potential_journal_entry_id: null, is_ignored: false, transaction_voucher_links: [], ...overrides,
  })
  /** The rows of the amounts asked for, from the first day asked for on. */
  const bankRows = (rows: Array<Record<string, unknown>>) => (calls: Chain) => {
    const arg = (method: string, column: string) => calls.find((c) => c.method === method && c.args[0] === column)?.args[1]
    const amounts = (arg('in', 'amount') as number[] | undefined) ?? []
    return { data: rows.filter((row) => amounts.includes(row.amount as number) && String(row.date) >= String(arg('gte', 'date'))) }
  }
  const AGI_OCTOBER = { kind: 'agi', year: 2026, month: 10 } as const
  const said = (date: string, amount = 30568) => [{ amount, signs: [{ code: 'same_ocr_bank_row', date }] }]

  it('says the day it left the bank, on the dry run and when it is made, and still makes it', async () => {
    db.setTable('transactions', bankRows([bankRow()]))
    const input = { cashAccountId: 'acct-1', source: AGI_OCTOBER, today: '2026-11-09' }

    expect(await prepareSkattekontoPaymentOrder(ctx, { ...input, dryRun: true })).toMatchObject({ ok: true, preview: { amount: 30568, looks_paid: said('2026-11-06') } })
    expect(await prepareSkattekontoPaymentOrder(ctx, input)).toMatchObject({ ok: true, data: { order: CREATED, looks_paid: said('2026-11-06') } })
  })

  it('counts from the day the declaration was to be paid when the payment is made long after it', async () => {
    db.setTable('transactions', bankRows([bankRow()]))
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: AGI_OCTOBER, today: '2026-12-14', dryRun: true })).toMatchObject({
      ok: true, preview: { requested_execution_date: '2026-12-15', looks_paid: said('2026-11-06') },
    })
  })

  it('counts moms paid when it was filed, weeks before its due date', async () => {
    // Q3 may be paid from the day the quarter ends.
    db.setTable('transactions', bankRows([bankRow({ amount: -77404, date: '2026-10-15' })]))
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: VAT_Q3, today: '2026-10-20', dryRun: true })).toMatchObject({
      ok: true, preview: { amount: 77404, looks_paid: said('2026-10-15', 77404) },
    })
    db.setTable('transactions', bankRows([bankRow({ amount: -77404, date: '2026-09-29' })]))
    const before = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: VAT_Q3, today: '2026-10-20', dryRun: true })
    if (!before.ok || !before.dryRun) throw new Error('expected a preview')
    expect(before.preview).not.toHaveProperty('looks_paid')
  })

  it.each([
    ['of the month before', { date: '2026-10-12' }],
    ['with another OCR number', { reference: '1655446688095' }],
    ['ignored here', { is_ignored: true }],
  ])('says nothing of a row %s', async (_, overrides) => {
    db.setTable('transactions', bankRows([bankRow(overrides)]))
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: AGI_OCTOBER, today: '2026-11-09', dryRun: true })
    if (!result.ok || !result.dryRun) throw new Error('expected a preview')
    expect(result.preview).not.toHaveProperty('looks_paid')
  })

  it('makes the payment without the line when the bank rows cannot be read', async () => {
    db.setTable('transactions', { data: null, error: { message: 'timeout' } })
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', source: AGI_OCTOBER, today: '2026-11-09' })
    expect(result).toMatchObject({ ok: true, data: { order: CREATED } })
    if (!result.ok || result.dryRun) throw new Error('expected an order')
    expect(result.data).not.toHaveProperty('looks_paid')
  })
})
