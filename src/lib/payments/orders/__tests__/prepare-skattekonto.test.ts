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

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
// Northmill payments are off unless a test switches them on for the company.
const northmill = vi.hoisted(() => ({ enabled: false, debtor: null as unknown }))
vi.mock('@/lib/payments/northmill/provider', () => ({ northmillPaymentsEnabled: () => northmill.enabled }))
vi.mock('@/lib/payments/northmill/debtor', () => ({ loadNorthmillDebtor: vi.fn(async () => northmill.debtor) }))

import { prepareSkattekontoPaymentOrder, type SkattekontoPaymentWarning } from '../prepare-skattekonto'

const COMPANY = 'company-1'
// A Friday; Skatteverket draws the next charge on Thursday 2026-11-12.
const TODAY = '2026-10-16'
const DUE = '2026-11-12'
const OCR = '1655446688087'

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
type OrderRow = {
  id: string
  status: string
  amount?: number
  executed_at?: string | null
  requested_execution_date?: string
  batch_id?: string | null
}

/**
 * payment_orders answers by what the chain asks: the open order of the
 * execution day ('id, status, amount, batch_id', filtered by the day asked
 * for; a row without a day is on every day), or the worklist's payments
 * underway (amount, status, executed_at).
 */
function paymentOrders(open: OrderRow[], underway: OrderRow[] = []) {
  return (calls: Chain) => {
    if (calls.some((c) => c.method === 'update')) throw new Error('no payment order is updated by the service')
    const select = calls.find((c) => c.method === 'select')?.args[0]
    if (select === 'id, status, amount, batch_id') {
      const day = calls.find((c) => c.method === 'eq' && c.args[0] === 'requested_execution_date')?.args[1]
      return { data: open.filter((o) => !o.requested_execution_date || o.requested_execution_date === day) }
    }
    return { data: underway }
  }
}

const UPCOMING = [
  { transaktionsdatum: DUE, forfallodatum: DUE, belopp_skatteverket: -12000 },
  { transaktionsdatum: DUE, forfallodatum: DUE, belopp_skatteverket: -3000 },
]

const snapshot = (saldoSkatteverket: number, ocrNummer?: string) => ({
  data: { value: { saldo: { saldoSkatteverket, ...(ocrNummer ? { ocrNummer } : {}) }, fetchedAt: Date.parse('2026-10-15T06:00:00Z') } },
})

const CREATED = { id: 'order-1', purpose: 'skattekonto', status: 'draft', amount: 11000 }

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

beforeEach(() => {
  northmill.enabled = false
  northmill.debtor = null
  resetPaymentInitiationProviders()
  registerPaymentInitiationProvider(provider)
  db = createTableMockSupabase({
    cash_accounts: { data: ACCOUNT },
    companies: { data: { org_number: '554466-8808', entity_type: 'aktiebolag' } },
    skattekonto_transactions: { data: UPCOMING },
    extension_data: snapshot(4000),
    payment_orders: paymentOrders([]),
    payment_order_events: { data: null },
    'rpc:create_skattekonto_payment_order': { data: { ok: true, order: CREATED } },
  })
  mock.supabase = db.supabase
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: 'user-1', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never }
})

function rpcArgs(): Record<string, unknown> {
  const [args] = db.findCall('rpc:create_skattekonto_payment_order', 'rpc') as [Record<string, unknown>]
  return args
}

describe('prepareSkattekontoPaymentOrder', () => {
  it('pays in what the next charge lacks, the banking day before Skatteverket draws it, with the company OCR', async () => {
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })

    expect(result).toEqual({ ok: true, data: { order: CREATED, warnings: [], replaced_draft_ids: [], source: null, balance: null } })
    expect(rpcArgs()).toMatchObject({
      p_company_id: COMPANY,
      p_cash_account_id: 'acct-1',
      p_debtor_snapshot: { iban: 'SE3550000000054910000003', bic: 'ESSESESS', bank_name: 'SEB', currency: 'SEK' },
      p_amount: 11000,
      p_requested_execution_date: '2026-11-11',
      p_reference: OCR,
      p_user_id: 'user-1',
    })
    expect(typeof rpcArgs().p_idempotency_key).toBe('string')
    // The payee is the database's to set: the caller sends none.
    expect(rpcArgs()).not.toHaveProperty('p_payee_bankgiro')
  })

  it("creates with the caller's own key, so a repeat is given the payment the first call made", async () => {
    const key = 'a1a1a1a1-0000-4000-8000-000000000001'
    await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY, idempotencyKey: key })
    expect(rpcArgs().p_idempotency_key).toBe(key)
  })

  it('stays the next charge by default: no declaration is read and no combined parts are answered (crm#1260)', async () => {
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY, dryRun: true })

    expect(result).toMatchObject({ ok: true, dryRun: true, preview: { amount: 11000, source: null } })
    if (!result.ok || !result.dryRun) throw new Error('expected a preview')
    expect(result.preview).not.toHaveProperty('combined')
    expect(db.tables()).not.toContain('agi_declarations')
    expect(db.tables()).not.toContain('deadlines')
    expect(db.findCalls('company_settings', 'select').map(([columns]) => columns)).not.toContain('vat_registered, moms_period')
  })

  it('takes the amount the person enters, rounded to öre, and refuses zero or less', async () => {
    await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', amount: 1234.567, today: TODAY })
    expect(rpcArgs().p_amount).toBe(1234.57)

    for (const amount of [0, -5, 0.004]) {
      const refused = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', amount, today: TODAY })
      expect(refused).toEqual({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'amount', reason: 'not_positive' } })
    }
  })

  it('makes no payment for a day further ahead than the bank takes, and never moves it to another day', async () => {
    // The last month of next year's preliminary tax, laid out in December: due 17 January 2028, so out on Friday the 14th.
    const ask = (executionDate: string, dryRun = false) =>
      prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', amount: 1716, executionDate, today: '2026-12-17', dryRun })

    for (const dryRun of [true, false]) {
      expect(await ask('2028-01-14', dryRun)).toEqual({
        ok: false,
        code: 'PAYMENT_DATE_TOO_FAR_AHEAD',
        details: { execution_date: '2028-01-14', latest_execution_date: '2027-12-17' },
      })
    }
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()

    // The month before it is within twelve months and is prepared as asked.
    expect(await ask('2027-12-10')).toMatchObject({ ok: true })
    expect(rpcArgs()).toMatchObject({ p_requested_execution_date: '2027-12-10' })
  })

  it('refuses when nothing is due and no amount is entered, and pays an entered amount on the earliest day', async () => {
    db.setTable('extension_data', snapshot(20000))

    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).toEqual({
      ok: false,
      code: 'SKATTEKONTO_PAYMENT_NOTHING_DUE',
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()

    db.setTable('skattekonto_transactions', { data: [] })
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', amount: 500, today: TODAY })
    expect(result.ok).toBe(true)
    // Monday 2026-10-19: the first banking day after today.
    expect(rpcArgs()).toMatchObject({ p_amount: 500, p_requested_execution_date: '2026-10-19' })
  })

  it('pays from a Northmill account when Northmill is the company\'s only way to pay through the bank', async () => {
    resetPaymentInitiationProviders()
    registerPaymentInitiationProvider({ id: 'northmill', isAvailableFor: () => true } as unknown as PaymentInitiationProvider)
    const source = { cash_account_id: 'acct-nm', updated_at: '2026-12-01 10:00:00+00', ledger_account: '1930', name: 'Företagskonto', bank_name: 'Northmill Bank', iban: null, clearing: '9751', account: '1234567', native_ocr: null }
    const nativeDebtor = { iban: '', bban: null, bic: '', name: 'Företagskonto', currency: 'SEK', bank_name: 'Northmill Bank', psu_type: 'business', northmill: source }

    // Without Northmill switched on the door stays closed.
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-nm', today: TODAY })).toEqual({
      ok: false,
      code: 'PAYMENTS_UNAVAILABLE',
      details: { reason: 'no_provider' },
    })

    northmill.enabled = true
    northmill.debtor = { ok: true, debtor: nativeDebtor }
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-nm', today: TODAY })
    expect(result.ok).toBe(true)
    // The Northmill source travels in the debtor snapshot: the database binds the order to Northmill from it.
    expect(rpcArgs()).toMatchObject({ p_cash_account_id: 'acct-nm', p_debtor_snapshot: { northmill: source }, p_amount: 11000, p_reference: OCR })

    // Another bank's account of the same company has no provider to pay through.
    northmill.debtor = null
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).toEqual({
      ok: false,
      code: 'PAYMENTS_UNAVAILABLE',
      details: { reason: 'no_provider' },
    })
  })

  it('lets a Northmill payment go out today, as Northmill\'s own Betalningsdatum offers, while another bank waits for the next banking day', async () => {
    resetPaymentInitiationProviders()
    registerPaymentInitiationProvider({ id: 'northmill', isAvailableFor: () => true } as unknown as PaymentInitiationProvider)
    const source = { cash_account_id: 'acct-nm', updated_at: '2026-12-01 10:00:00+00', ledger_account: '1930', name: 'Företagskonto', bank_name: 'Northmill Bank', iban: null, clearing: '9751', account: '1234567', native_ocr: null }
    northmill.enabled = true
    northmill.debtor = { ok: true, debtor: { iban: '', bban: null, bic: '', name: 'Företagskonto', currency: 'SEK', bank_name: 'Northmill Bank', psu_type: 'business', northmill: source } }

    // TODAY is Friday 2026-10-16, a banking day.
    const preview = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-nm', amount: 500, executionDate: TODAY, today: TODAY, dryRun: true })
    expect(preview).toMatchObject({ ok: true, preview: { requested_execution_date: TODAY, earliest_execution_date: TODAY, date_moved_from: null } })
    await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-nm', amount: 500, executionDate: TODAY, today: TODAY })
    expect(rpcArgs()).toMatchObject({ p_requested_execution_date: TODAY })
    // A day the bank does not pay on still moves to the next banking day.
    const weekend = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-nm', amount: 500, executionDate: '2026-10-17', today: TODAY, dryRun: true })
    expect(weekend).toMatchObject({ ok: true, preview: { requested_execution_date: '2026-10-19' } })
    // A charge still pays the banking day before Skatteverket draws.
    const charge = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-nm', today: TODAY, dryRun: true })
    expect(charge).toMatchObject({ ok: true, preview: { requested_execution_date: '2026-11-11' } })

    // From another bank today is no day the bank takes.
    northmill.debtor = null
    resetPaymentInitiationProviders()
    registerPaymentInitiationProvider(provider)
    const other = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', amount: 500, executionDate: TODAY, today: TODAY, dryRun: true })
    expect(other).toMatchObject({ ok: true, preview: { requested_execution_date: '2026-10-19', earliest_execution_date: '2026-10-19', date_moved_from: TODAY } })
  })

  it('refuses to add another bank\'s payment to a day whose draft is bound to Northmill', async () => {
    const open = paymentOrders([{ id: 'nm-draft', status: 'draft', amount: 500 }])
    db.setTable('payment_orders', (calls: Chain) =>
      calls.find((c) => c.method === 'select')?.args[0] === 'provider' ? { data: { provider: 'northmill' } } : open(calls),
    )
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).toEqual({
      ok: false,
      code: 'SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT',
      details: { payment_order_id: 'nm-draft', status: 'draft', requested_execution_date: '2026-11-11', reason: 'other_bank' },
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()
  })

  it('pays in a saldo standing below zero on the earliest day the bank takes, with no draw to be late for', async () => {
    db.setTable('skattekonto_transactions', { data: [] })
    db.setTable('extension_data', snapshot(-12345))

    const preview = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY, dryRun: true })
    expect(preview).toMatchObject({
      ok: true,
      preview: {
        amount: 12345,
        requested_execution_date: '2026-10-19',
        warnings: [],
        due: { kind: 'negative_balance', date: TODAY, charge: 0, balance: -12345, amount: 12345 },
      },
    })

    await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })
    expect(rpcArgs()).toMatchObject({ p_amount: 12345, p_requested_execution_date: '2026-10-19', p_reference: OCR })
  })

  it('subtracts a payment executed since the saldo was fetched from the default amount', async () => {
    db.setTable('payment_orders', paymentOrders([], [{ id: 'paid-1', status: 'executed', amount: 6000, executed_at: '2026-10-15T09:00:00Z' }]))
    await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })
    expect(rpcArgs().p_amount).toBe(5000)
  })

  it('derives a sole trader\'s OCR under the legal form when no charge has given one', async () => {
    db.setTable('skattekonto_transactions', { data: [] })
    db.setTable('companies', { data: { org_number: '800374-0118', entity_type: 'enskild_firma' } })
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', amount: 500, today: TODAY })
    expect(result.ok).toBe(true)
    expect(rpcArgs().p_reference).toBe('1980037401181')
  })

  it('prepares nothing when the OCR Skatteverket reported cannot be read: the derived one may be another skattekonto', async () => {
    db.setTable('skattekonto_transactions', { data: [] })
    // The saldo is read first, from the same row; the read of the OCR is the one that fails.
    db.setTable('extension_data', [snapshot(4000), { error: { message: 'canceling statement due to statement timeout', code: '57014' } }])
    await expect(prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', amount: 500, today: TODAY })).rejects.toMatchObject({
      name: 'ReportedOcrUnreadError',
      code: '57014',
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()
  })

  it.each(['payment_orders', 'extension_data', 'skattekonto_transactions'])(
    'sizes no payment when %s cannot be read once: a covered charge, or one already being paid, would be paid again',
    async (table) => {
      // Fails the first time only, as a timeout does; every later read of it answers.
      let failed = false
      const answers: Record<string, unknown> = {
        payment_orders: [],
        extension_data: snapshot(4000, '1655446688087').data,
        skattekonto_transactions: UPCOMING,
      }
      db.setTable(table, () => {
        if (failed) return { data: answers[table] }
        failed = true
        return { error: { message: 'canceling statement due to statement timeout', code: '57014' } }
      })
      await expect(prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).rejects.toMatchObject({ code: '57014' })
      expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()
    },
  )

  it('refuses without an OCR number, and uses the one Skatteverket reported when the company has no org number', async () => {
    db.setTable('companies', { data: { org_number: null, entity_type: 'aktiebolag' } })
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).toEqual({
      ok: false,
      code: 'SKATTEKONTO_PAYMENT_OCR_MISSING',
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()

    db.setTable('extension_data', snapshot(4000, '1655446688087'))
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })
    expect(result.ok).toBe(true)
    expect(rpcArgs().p_reference).toBe('1655446688087')
  })

  it('warns that a payment on or after the due date is late, and moves a day the bank does not take', async () => {
    const onDue = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', executionDate: DUE, today: TODAY })
    expect(onDue).toMatchObject({ ok: true, data: { warnings: [{ code: 'late', due: DUE }] } })

    // Saturday 2026-11-14 becomes Monday 2026-11-16, after the charge is drawn.
    const weekend = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', executionDate: '2026-11-14', today: TODAY })
    expect(weekend).toMatchObject({
      ok: true,
      data: {
        warnings: [
          { code: 'date_moved', from: '2026-11-14', to: '2026-11-16' },
          { code: 'late', due: DUE },
        ],
      },
    })

    const past = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', executionDate: '2026-10-15', today: TODAY })
    expect(past).toEqual({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'execution_date', reason: 'in_the_past' } })
  })

  it('calls the default late when the charge is drawn on the first day the bank takes', async () => {
    // Drawn Monday 2026-10-19: the banking day before it is today, which the bank no longer takes.
    db.setTable('skattekonto_transactions', { data: [{ transaktionsdatum: '2026-10-19', forfallodatum: '2026-10-19', belopp_skatteverket: -1000 }] })
    db.setTable('extension_data', snapshot(0))
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })
    expect(result).toMatchObject({ ok: true, data: { warnings: [{ code: 'late', due: '2026-10-19' }] } })
    expect(rpcArgs().p_requested_execution_date).toBe('2026-10-19')
  })

  it('answers the payment it would make on a dry run and writes nothing', async () => {
    db.setTable('payment_orders', paymentOrders([{ id: 'old-draft', status: 'draft', amount: 3433 }]))

    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY, dryRun: true })

    expect(result).toEqual({
      ok: true,
      dryRun: true,
      preview: {
        cash_account_id: 'acct-1',
        debtor: { bank_name: 'SEB', bic: 'ESSESESS' },
        amount: 11000,
        currency: 'SEK',
        requested_execution_date: '2026-11-11',
        earliest_execution_date: '2026-10-19',
        date_moved_from: null,
        due: { kind: 'charge', date: DUE, charge: 15000, balance: 4000, amount: 11000 },
        payee: { type: 'bankgiro', label: 'BG 5050-1055', name: 'Skatteverket' },
        reference: { type: 'ocr', value: OCR },
        warnings: [],
        replaces_drafts: 0,
        merges_into: { payment_order_id: 'old-draft', status: 'draft', amount: 3433, total: 14433 },
        source: null,
        balance: null,
      },
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()
    expect(db.findCalls('payment_orders', 'update')).toEqual([])
    expect(db.findCalls('payment_order_events', 'insert')).toEqual([])
  })

  it('adds to the same day\'s order nobody signed yet instead of replacing it, and answers what it was added to (crm#1485)', async () => {
    db.setTable('payment_orders', paymentOrders([{ id: 'agi-order', status: 'approved', amount: 30232, requested_execution_date: '2026-11-11' }]))
    db.setTable('rpc:create_skattekonto_payment_order', {
      data: {
        ok: true,
        order: { id: 'agi-order', purpose: 'skattekonto', status: 'draft', amount: 33665 },
        merged: { previous_amount: '30232.00', added_amount: '3433.00' },
      },
    })

    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', amount: 3433, today: TODAY })

    expect(result).toMatchObject({
      ok: true,
      data: {
        order: { id: 'agi-order', status: 'draft', amount: 33665 },
        replaced_draft_ids: [],
        merged_into: { payment_order_id: 'agi-order', status: 'draft', amount: 30232, total: 33665 },
      },
    })
    expect(rpcArgs()).toMatchObject({ p_amount: 3433, p_requested_execution_date: '2026-11-11' })
    // Nothing is cancelled any more: the database adds to the day's order.
    expect(db.findCalls('payment_orders', 'update')).toEqual([])
  })

  it('lets another day have its own payment while one is signed (crm#1485)', async () => {
    db.setTable('payment_orders', paymentOrders([{ id: 'signed-1', status: 'accepted', amount: 30232, requested_execution_date: '2026-11-11' }]))

    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', amount: 3433, executionDate: '2026-11-10', today: TODAY })

    expect(result).toMatchObject({ ok: true, data: { order: CREATED } })
    expect(rpcArgs()).toMatchObject({ p_amount: 3433, p_requested_execution_date: '2026-11-10' })
  })

  it('refuses while the same day\'s payment is signed or at the bank, and maps the database refusal the same way', async () => {
    db.setTable('payment_orders', paymentOrders([{ id: 'signed-1', status: 'awaiting_signature', amount: 30232 }]))
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).toEqual({
      ok: false,
      code: 'SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT',
      details: { payment_order_id: 'signed-1', status: 'awaiting_signature', requested_execution_date: '2026-11-11' },
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()

    // Approved but already claimed for signing is in payment too.
    db.setTable('payment_orders', paymentOrders([{ id: 'claimed-1', status: 'approved', amount: 30232, batch_id: 'batch-1' }]))
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).toMatchObject({
      ok: false,
      code: 'SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT',
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()

    db.setTable('payment_orders', paymentOrders([]))
    db.setTable('rpc:create_skattekonto_payment_order', { data: { ok: false, code: 'already_in_payment', details: {} } })
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).toMatchObject({
      ok: false,
      code: 'SKATTEKONTO_PAYMENT_ALREADY_IN_PAYMENT',
    })
  })

  it('is closed without a payments provider, and in a sandbox company', async () => {
    resetPaymentInitiationProviders()
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).toEqual({
      ok: false,
      code: 'PAYMENTS_UNAVAILABLE',
      details: { reason: 'no_provider' },
    })

    registerPaymentInitiationProvider(provider)
    db.setTable('company_settings', { data: { is_sandbox: true } })
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).toEqual({
      ok: false,
      code: 'PAYMENTS_UNAVAILABLE',
      details: { reason: 'sandbox' },
    })
    expect(db.findCall('rpc:create_skattekonto_payment_order', 'rpc')).toBeUndefined()
  })

  it('refuses an account that cannot pay through the bank', async () => {
    db.setTable('cash_accounts', { data: { ...ACCOUNT, currency: 'EUR' } })
    expect(await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY })).toEqual({
      ok: false,
      code: 'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE',
      details: { reason: 'not_sek' },
    })
  })
})

describe('an earlier payment of the same amount, with no declaration named', () => {
  const like = (overrides: Record<string, unknown> = {}) => ({
    id: 'earlier', status: 'accepted', amount: 9000, requested_execution_date: '2026-10-19', executed_at: null, created_at: '2026-10-15T10:00:00Z', signing: null, ...overrides,
  })
  /** The open order of a day, the worklist's payments underway, and the payments made since a day. */
  const orders = (earlier: Array<Record<string, unknown>>, underway: OrderRow[] = []) => (calls: Chain) =>
    calls.some((c) => c.method === 'gte' && c.args[0] === 'created_at')
      ? { data: earlier.filter((row) => String(row.created_at) >= String(calls.find((c) => c.method === 'gte')!.args[1])) }
      : paymentOrders([], underway)(calls)
  const warned = async (input: { amount?: number }) => {
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY, dryRun: true, ...input })
    if (!result.ok || !result.dryRun) throw new Error('expected a preview')
    return (result.preview.warnings as SkattekontoPaymentWarning[]).filter((w) => w.code === 'possible_duplicate')
  }

  it('is named when the person entered the amount, as it is where the payment is signed', async () => {
    db.setTable('payment_orders', orders([like()]))
    expect(await warned({ amount: 9000 })).toEqual([
      { code: 'possible_duplicate', payment_order_id: 'earlier', executed_at: null, status: 'accepted', requested_execution_date: '2026-10-19', pays_declaration: true },
    ])
    expect(await warned({ amount: 9000.01 })).toEqual([])
  })

  it('is named from the first day of the month before on', async () => {
    db.setTable('payment_orders', orders([like({ created_at: '2026-08-31T21:59:00Z' })]))
    expect(await warned({ amount: 9000 })).toEqual([])
    db.setTable('payment_orders', orders([like({ created_at: '2026-08-31T22:00:00Z' })]))
    expect(await warned({ amount: 9000 })).toHaveLength(1)
  })

  it('is not named beside what the next charge lacks: the payments on their way are taken off that already', async () => {
    db.setTable('payment_orders', orders([like({ amount: 11000 })]))
    expect(await warned({})).toEqual([])
  })
})

describe('a payment the bank rows say is made already, with no declaration named', () => {
  const bankRow = (amount: number, date: string) => ({
    id: 'tx-1', date, value_date: date, amount: -amount, currency: 'SEK', cash_account_id: 'acct-1', description: 'Bg-bet. via internet',
    original_description: null, reference: OCR, counterparty_iban: null, journal_entry_id: null, potential_journal_entry_id: null, is_ignored: false, transaction_voucher_links: [],
  })
  const preview = async (input: { amount?: number; today?: string }) => {
    const result = await prepareSkattekontoPaymentOrder(ctx, { cashAccountId: 'acct-1', today: TODAY, dryRun: true, ...input })
    if (!result.ok || !result.dryRun) throw new Error('expected a preview')
    return result.preview
  }

  it('is said of the next charge, which the bank rows are not taken off', async () => {
    db.setTable('transactions', { data: [bankRow(11000, '2026-11-04')] })
    expect(await preview({ today: '2026-11-06' })).toMatchObject({ amount: 11000, looks_paid: [{ amount: 11000, signs: [{ code: 'same_ocr_bank_row', date: '2026-11-04' }] }] })
  })

  it('is said of the whole charge, paid in the online bank, when the saldo makes the payment smaller', async () => {
    // Skatteverket draws 15 000; with 4 000 on the account 11 000 is asked for.
    db.setTable('transactions', { data: [bankRow(15000, '2026-11-04')] })
    expect(await preview({ today: '2026-11-06' })).toMatchObject({ amount: 11000, looks_paid: [{ amount: 15000 }] })
  })

  it('is said of the day\'s unsigned payment that this amount is added to', async () => {
    db.setTable('payment_orders', paymentOrders([{ id: 'draft', status: 'draft', amount: 8000, requested_execution_date: '2026-10-19' }]))
    db.setTable('transactions', { data: [bankRow(8000, '2026-10-14')] })
    db.setTable('skattekonto_transactions', { data: [] })
    expect(await preview({ amount: 5000 })).toMatchObject({ amount: 5000, merges_into: { total: 13000 }, looks_paid: [{ amount: 8000 }] })
  })

  it('is said of a debt only for an amount the person entered: the bank rows are taken off the debt itself', async () => {
    db.setTable('extension_data', snapshot(-5000))
    db.setTable('skattekonto_transactions', { data: [] })
    db.setTable('transactions', (calls: Chain) => ({ data: calls.some((c) => c.method === 'in' && c.args[0] === 'amount') ? [bankRow(5000, '2026-10-12')] : [] }))
    expect(await preview({})).toMatchObject({ amount: 5000, due: { kind: 'negative_balance' } })
    expect(await preview({})).not.toHaveProperty('looks_paid')
    expect(await preview({ amount: 5000 })).toMatchObject({ looks_paid: [{ amount: 5000 }] })
  })
})
