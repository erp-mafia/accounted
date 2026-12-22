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
const northmill = vi.hoisted(() => ({ enabled: false, debtor: null as unknown }))
vi.mock('@/lib/payments/northmill/provider', () => ({ northmillPaymentsEnabled: () => northmill.enabled }))
vi.mock('@/lib/payments/northmill/debtor', () => ({ loadNorthmillDebtor: vi.fn(async () => northmill.debtor) }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))

import { prepareManualPaymentOrder, resolveManualPayee, type PrepareManualPaymentInput } from '../prepare-manual'

const COMPANY = 'company-1'
// A Friday: the earliest day the bank takes is Monday 2026-10-19.
const TODAY = '2026-10-16'

const ACCOUNT = {
  id: 'acct-1',
  iban: 'SE4550000000058398257466',
  currency: 'SEK',
  name: 'Företagskonto',
  enabled: true,
  bank_connection: { bank_name: 'SEB', affiliated_aspsp_id: null, psu_type: 'business' },
}

const provider = { id: 'open_payments', isAvailableFor: () => true } as unknown as PaymentInitiationProvider

type Chain = Array<{ method: string; args: unknown[] }>

/** Whether a read is the counter-account check's list of the company's bank ledgers. */
const readsLedgers = (calls: Chain) => calls.some((c) => c.method === 'select' && c.args[0] === 'ledger_account')

/** cash_accounts answers the debtor read with the account, and the counter-account check with the bank ledgers given. */
function cashAccounts(ledgers: string[], account: Record<string, unknown> = ACCOUNT) {
  return (calls: Chain) => (readsLedgers(calls) ? { data: ledgers.map((ledger_account) => ({ ledger_account })) } : { data: account })
}

/** chart_of_accounts answers the account asked for from the chart given. */
function chart(accounts: Array<{ account_number: string; account_class: number; is_active: boolean }>) {
  return (calls: Chain) => {
    const number = calls.find((c) => c.method === 'eq' && c.args[0] === 'account_number')?.args[1]
    return { data: accounts.find((a) => a.account_number === number) ?? null }
  }
}

const CREATED = { id: 'order-1', purpose: 'manual', status: 'draft', amount: 25000, payee_check: 'new', counter_account: '2393' }

const BASE: PrepareManualPaymentInput = {
  cashAccountId: 'acct-1',
  amount: 25000,
  payee: { type: 'bank_account', clearing: '5000', account: '1234567', name: 'Anna Andersson' },
  message: 'Amortering lån',
  counterAccount: '2393',
  idempotencyKey: '7d1b1f56-9a4e-4c6c-8a35-2f0f3f7a1e11',
  today: TODAY,
}

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

beforeEach(() => {
  northmill.enabled = false
  northmill.debtor = null
  resetPaymentInitiationProviders()
  registerPaymentInitiationProvider(provider)
  db = createTableMockSupabase({
    cash_accounts: cashAccounts(['1930']),
    chart_of_accounts: chart([
      { account_number: '2393', account_class: 2, is_active: true },
      { account_number: '2898', account_class: 2, is_active: false },
      { account_number: '1930', account_class: 1, is_active: true },
      { account_number: '6110', account_class: 6, is_active: true },
      { account_number: '2440', account_class: 2, is_active: true },
      { account_number: '1510', account_class: 1, is_active: true },
      { account_number: '2641', account_class: 2, is_active: true },
      { account_number: '2650', account_class: 2, is_active: true },
      { account_number: '1630', account_class: 1, is_active: true },
      { account_number: '2710', account_class: 2, is_active: true },
      { account_number: '2099', account_class: 2, is_active: true },
      { account_number: '2069', account_class: 2, is_active: true },
    ]),
    company_settings: { data: { is_sandbox: false } },
    'rpc:create_manual_payment_order': { data: { ok: true, order: CREATED } },
  })
  mock.supabase = db.supabase
  ctx = { supabase: db.supabase as never, companyId: COMPANY, userId: 'user-1', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never }
})

function rpcArgs(): Record<string, unknown> {
  const [args] = db.findCall('rpc:create_manual_payment_order', 'rpc') as [Record<string, unknown>]
  return args
}

describe('prepareManualPaymentOrder', () => {
  it('creates a draft to the bank account named, on the earliest banking day, booked against the chosen account', async () => {
    const result = await prepareManualPaymentOrder(ctx, BASE)

    expect(result).toEqual({ ok: true, data: { order: CREATED, warnings: [] } })
    expect(rpcArgs()).toEqual({
      p_company_id: COMPANY,
      p_cash_account_id: 'acct-1',
      p_debtor_snapshot: expect.objectContaining({ iban: 'SE4550000000058398257466', currency: 'SEK' }),
      p_amount: 25000,
      p_requested_execution_date: '2026-10-19',
      p_payee_type: 'bank_account',
      p_payee_bankgiro: null,
      p_payee_plusgiro: null,
      p_payee_clearing: '5000',
      p_payee_account: '1234567',
      p_payee_name: 'Anna Andersson',
      p_reference: 'Amortering lån',
      p_counter_account: '2393',
      p_idempotency_key: BASE.idempotencyKey,
      p_user_id: 'user-1',
    })
  })

  it('pays a bankgiro by its digits and cuts the message to the giro field', async () => {
    await prepareManualPaymentOrder(ctx, {
      ...BASE,
      payee: { type: 'bankgiro', number: '5050-1055', name: 'Långivaren AB' },
      message: 'Återbetalning enligt avtal 2026-03-01',
    })
    expect(rpcArgs()).toMatchObject({
      p_payee_type: 'bankgiro',
      p_payee_bankgiro: '50501055',
      p_payee_clearing: null,
      p_payee_account: null,
      p_reference: 'Återbetalning enligt avta',
    })
  })

  it('moves a day the bank does not pay on to the next banking day, and says so', async () => {
    const result = await prepareManualPaymentOrder(ctx, { ...BASE, executionDate: '2026-10-24' })
    expect(rpcArgs().p_requested_execution_date).toBe('2026-10-26')
    expect(result).toMatchObject({ ok: true, data: { warnings: [{ code: 'date_moved', from: '2026-10-24', to: '2026-10-26' }] } })
  })

  it('makes no payment for a day further ahead than the bank takes', async () => {
    expect(await prepareManualPaymentOrder(ctx, { ...BASE, executionDate: '2027-10-18' })).toEqual({
      ok: false,
      code: 'PAYMENT_DATE_TOO_FAR_AHEAD',
      details: { execution_date: '2027-10-18', latest_execution_date: '2027-10-15' },
    })
    expect(db.findCall('rpc:create_manual_payment_order', 'rpc')).toBeUndefined()
  })

  it('refuses a payee whose number fails its check', async () => {
    for (const payee of [
      { type: 'bankgiro' as const, number: '5050-1056', name: 'X' },
      { type: 'plusgiro' as const, number: '12345-1', name: 'X' },
      { type: 'bank_account' as const, clearing: '12', account: '1234567', name: 'X' },
      { type: 'bank_account' as const, clearing: '5000', account: '', name: 'X' },
    ]) {
      const refused = await prepareManualPaymentOrder(ctx, { ...BASE, payee })
      expect(refused).toMatchObject({ ok: false, code: 'MANUAL_PAYMENT_PAYEE_INVALID' })
    }
    expect(db.findCalls('rpc:create_manual_payment_order', 'rpc')).toHaveLength(0)
  })

  it('books only against an active balance-sheet account that no bank account and no other flow holds', async () => {
    const cases: Array<[string, string]> = [
      ['6110', 'not_balance_sheet'],
      ['2898', 'not_in_chart'],
      ['2399', 'not_in_chart'],
      ['1930', 'bank_account_ledger'],
      // The supplier and customer ledgers, moms and the skattekonto are paid through their own flows.
      ['2440', 'owned_by_another_flow'],
      ['1510', 'owned_by_another_flow'],
      ['2641', 'owned_by_another_flow'],
      ['2650', 'owned_by_another_flow'],
      ['1630', 'owned_by_another_flow'],
      ['2710', 'owned_by_another_flow'],
      // Årets resultat holds only the year's result: the year-end closing writes it.
      ['2099', 'owned_by_another_flow'],
      ['2069', 'owned_by_another_flow'],
    ]
    for (const [counterAccount, reason] of cases) {
      const refused = await prepareManualPaymentOrder(ctx, { ...BASE, counterAccount })
      expect(refused).toEqual({ ok: false, code: 'MANUAL_PAYMENT_COUNTER_ACCOUNT_INVALID', details: { counter_account: counterAccount, reason } })
    }
    expect(db.findCalls('rpc:create_manual_payment_order', 'rpc')).toHaveLength(0)
  })

  it('refuses an amount of zero or less, a missing name or message, and a day in the past', async () => {
    expect(await prepareManualPaymentOrder(ctx, { ...BASE, amount: 0.004 })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'amount' } })
    expect(await prepareManualPaymentOrder(ctx, { ...BASE, payee: { ...BASE.payee, name: '  ' } })).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'payee_name', reason: 'missing' },
    })
    expect(await prepareManualPaymentOrder(ctx, { ...BASE, message: '   ' })).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'message' } })
    expect(await prepareManualPaymentOrder(ctx, { ...BASE, executionDate: '2026-10-15' })).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'execution_date', reason: 'in_the_past' },
    })
  })

  it('pays only from an account in kronor', async () => {
    db.setTable('cash_accounts', cashAccounts([], { ...ACCOUNT, currency: 'EUR' }))
    const refused = await prepareManualPaymentOrder(ctx, BASE)
    expect(refused).toEqual({ ok: false, code: 'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE', details: { reason: 'not_sek' } })
    expect(db.findCalls('rpc:create_manual_payment_order', 'rpc')).toHaveLength(0)
  })

  it('is closed without a payment provider and in a sandbox company', async () => {
    resetPaymentInitiationProviders()
    expect(await prepareManualPaymentOrder(ctx, BASE)).toEqual({ ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'no_provider' } })

    registerPaymentInitiationProvider(provider)
    db.setTable('company_settings', { data: { is_sandbox: true } })
    expect(await prepareManualPaymentOrder(ctx, BASE)).toEqual({ ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'sandbox' } })
  })

  it("pays from a Northmill account when Northmill is the company's only way to pay through the bank", async () => {
    resetPaymentInitiationProviders()
    registerPaymentInitiationProvider({ id: 'northmill', isAvailableFor: () => true } as unknown as PaymentInitiationProvider)
    const source = { cash_account_id: 'acct-nm', updated_at: '2026-12-01 10:00:00+00', ledger_account: '1930', name: 'Företagskonto', bank_name: 'Northmill Bank', iban: null, clearing: '9751', account: '1234567', native_ocr: null }
    const nativeDebtor = { iban: '', bban: null, bic: '', name: 'Företagskonto', currency: 'SEK', bank_name: 'Northmill Bank', psu_type: 'business', northmill: source }

    // Without Northmill switched on the door stays closed.
    expect(await prepareManualPaymentOrder(ctx, { ...BASE, cashAccountId: 'acct-nm' })).toEqual({
      ok: false,
      code: 'PAYMENTS_UNAVAILABLE',
      details: { reason: 'no_provider' },
    })

    northmill.enabled = true
    northmill.debtor = { ok: true, debtor: nativeDebtor }
    expect(await prepareManualPaymentOrder(ctx, { ...BASE, cashAccountId: 'acct-nm' })).toMatchObject({ ok: true })
    // The Northmill source travels in the debtor snapshot: the database binds the order to Northmill from it.
    expect(rpcArgs()).toMatchObject({ p_cash_account_id: 'acct-nm', p_debtor_snapshot: { northmill: source }, p_amount: 25000 })

    // Another bank's account of the same company has no provider to pay through.
    northmill.debtor = null
    expect(await prepareManualPaymentOrder(ctx, BASE)).toEqual({ ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'no_provider' } })
  })

  it('is refused where supplier payments wait for an attest, and when the policy cannot be read: nothing to attest', async () => {
    db.setTable('company_attest_policies', { data: { enabled: true } })
    expect(await prepareManualPaymentOrder(ctx, BASE)).toEqual({ ok: false, code: 'MANUAL_PAYMENT_ATTEST_POLICY' })

    db.setTable('company_attest_policies', { error: { message: 'connection reset' } })
    expect(await prepareManualPaymentOrder(ctx, BASE)).toEqual({ ok: false, code: 'MANUAL_PAYMENT_ATTEST_POLICY' })
    expect(db.findCalls('rpc:create_manual_payment_order', 'rpc')).toHaveLength(0)

    // Kontantmetoden has no attest step, policy or not; nor has a policy switched off.
    db.setTable('company_attest_policies', { data: { enabled: true } })
    db.setTable('company_settings', { data: { is_sandbox: false, accounting_method: 'cash' } })
    expect(await prepareManualPaymentOrder(ctx, BASE)).toMatchObject({ ok: true })
    db.setTable('company_attest_policies', { data: { enabled: false } })
    db.setTable('company_settings', { data: { is_sandbox: false, accounting_method: 'accrual' } })
    expect(await prepareManualPaymentOrder(ctx, BASE)).toMatchObject({ ok: true })
  })

  it("names the database's refusal by its code", async () => {
    db.setTable('rpc:create_manual_payment_order', { data: { ok: false, code: 'counter_account_invalid', details: { counter_account: '2393' } } })
    expect(await prepareManualPaymentOrder(ctx, BASE)).toMatchObject({ ok: false, code: 'MANUAL_PAYMENT_COUNTER_ACCOUNT_INVALID' })

    db.setTable('rpc:create_manual_payment_order', { data: { ok: false, code: 'idempotency_mismatch' } })
    expect(await prepareManualPaymentOrder(ctx, BASE)).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_IDEMPOTENCY_MISMATCH' })

    db.setTable('rpc:create_manual_payment_order', { data: { ok: false, code: 'payee_rejected' } })
    expect(await prepareManualPaymentOrder(ctx, BASE)).toMatchObject({ ok: false, code: 'MANUAL_PAYMENT_PAYEE_REJECTED' })
  })
})

describe('resolveManualPayee', () => {
  it('reads each kind with the supplier payment rules', () => {
    expect(resolveManualPayee({ type: 'plusgiro', number: '42 33 9-2', name: 'X' })).toEqual({ ok: true, payee: { type: 'plusgiro', plusgiro: '423392' } })
    expect(resolveManualPayee({ type: 'bankgiro', number: '', name: 'X' })).toEqual({ ok: false, reason: 'payee_missing' })
    expect(resolveManualPayee({ type: 'bank_account', clearing: '', account: '', name: 'X' })).toEqual({ ok: false, reason: 'payee_missing' })
  })
})
