/**
 * Betala via banken on the Utlägg page (lib/expenses/bank-payment.ts): one
 * draft payment order of an employee's claims, to the account on the employee
 * card. The database function checks every refusal again under a lock
 * (tests/pg/payment-orders-expense-payout.pg.test.ts); here only that each
 * one is named before it is asked, and what the function is asked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

const mock = vi.hoisted(() => ({
  supabase: null as unknown,
  door: vi.fn(),
  sandbox: vi.fn(),
  attests: vi.fn(),
  debtor: vi.fn(),
  payslipLines: vi.fn(),
  bankPayments: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
vi.mock('@/lib/payments/orders/switched-on', () => ({ openPaymentsDoor: (...a: unknown[]) => mock.door(...a) }))
vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: (...a: unknown[]) => mock.sandbox(...a) }))
vi.mock('@/lib/composition/payment-attest-gate', () => ({
  PAYMENT_ATTEST_GATE: { attestsSupplierInvoices: (...a: unknown[]) => mock.attests(...a) },
}))
vi.mock('@/lib/payments/orders/debtor', () => ({ loadDebtor: (...a: unknown[]) => mock.debtor(...a) }))
vi.mock('@/lib/salary/expense-claim-payout-state', () => ({
  readPayslipLinesForClaims: (...a: unknown[]) => mock.payslipLines(...a),
  readLiveBankPaymentsForClaims: (...a: unknown[]) => mock.bankPayments(...a),
}))

import { prepareExpensePayoutOrder, type PrepareExpensePayoutInput } from '../bank-payment'

const COMPANY = 'company-1'
// A Friday: the earliest day the bank takes is Monday 2026-10-19.
const TODAY = '2026-10-16'
const DEBTOR = { iban: 'SE4550000000058398257466', currency: 'SEK' }
const CREATED = { id: 'order-1', purpose: 'expense_payout', status: 'draft', amount: 1446.5, payee_check: 'unchecked' }

const claim = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  status: 'registered',
  employee_id: 'emp-1',
  liability_account: '2820',
  amount_sek: 100,
  ...overrides,
})

const EMPLOYEE = { id: 'emp-1', first_name: 'Anna', last_name: 'Berg', clearing_number: '8327-9', bank_account_number: '123 456 789-0' }

const BASE: PrepareExpensePayoutInput = {
  claimIds: ['c-a', 'c-b'],
  cashAccountId: 'acct-1',
  idempotencyKey: '7d1b1f56-9a4e-4c6c-8a35-2f0f3f7a1e11',
  today: TODAY,
}

let db: ReturnType<typeof createTableMockSupabase>
let ctx: OperationContext

beforeEach(() => {
  vi.clearAllMocks()
  mock.door.mockResolvedValue({ ok: true })
  mock.sandbox.mockResolvedValue(false)
  mock.attests.mockResolvedValue(false)
  mock.debtor.mockResolvedValue({ ok: true, debtor: DEBTOR })
  mock.payslipLines.mockResolvedValue(new Map())
  mock.bankPayments.mockResolvedValue(new Map())
  db = createTableMockSupabase({
    expense_claims: { data: [claim('c-a'), claim('c-b')] },
    employees: { data: EMPLOYEE },
    payment_orders: { data: null },
    'rpc:create_expense_payout_payment_order': { data: { ok: true, order: CREATED } },
  })
  mock.supabase = db.supabase
  ctx = {
    supabase: db.supabase as never,
    companyId: COMPANY,
    userId: 'user-1',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  }
})

function rpcCalls(): Array<Record<string, unknown>> {
  return db.findCalls('rpc:create_expense_payout_payment_order', 'rpc').map(([args]) => args as Record<string, unknown>)
}

describe('prepareExpensePayoutOrder', () => {
  it('asks the database for one draft of the claims, on the earliest banking day, with "Utlägg" as the message', async () => {
    const result = await prepareExpensePayoutOrder(ctx, BASE)

    expect(result).toEqual({ ok: true, data: { order: CREATED, warnings: [] } })
    // The amount and the payee are never sent: the function reads them from the claims and the card.
    expect(rpcCalls()).toEqual([
      {
        p_company_id: COMPANY,
        p_claim_ids: ['c-a', 'c-b'],
        p_cash_account_id: 'acct-1',
        p_debtor_snapshot: DEBTOR,
        p_requested_execution_date: '2026-10-19',
        p_reference: 'Utlägg',
        p_idempotency_key: BASE.idempotencyKey,
        p_user_id: 'user-1',
      },
    ])
    expect(db.findCall('expense_claims', 'eq')).toEqual(['company_id', COMPANY])
    expect(db.findCall('employees', 'eq')).toEqual(['company_id', COMPANY])
  })

  it('sends each claim once, cuts the message to the giro field and moves a weekend day on', async () => {
    const result = await prepareExpensePayoutOrder(ctx, {
      ...BASE,
      claimIds: ['c-a', 'c-b', 'c-a'],
      message: 'Utlägg för resan till Göteborg i oktober',
      executionDate: '2026-10-24',
    })
    expect(rpcCalls()[0]).toMatchObject({
      p_claim_ids: ['c-a', 'c-b'],
      p_reference: 'Utlägg för resan till Göt',
      p_requested_execution_date: '2026-10-26',
    })
    expect(result).toMatchObject({ ok: true, data: { warnings: [{ code: 'date_moved', from: '2026-10-24', to: '2026-10-26' }] } })
  })

  it('answers a second send of the same form with the draft it made, although that draft now holds the claims', async () => {
    const draft = { ...CREATED, idempotency_key: BASE.idempotencyKey }
    db.setTable('payment_orders', { data: draft })
    mock.bankPayments.mockResolvedValue(
      new Map([['c-a', { payment_order_id: 'order-1', status: 'draft', requested_execution_date: '2026-10-19', matched_transaction_id: null, claim_ids: ['c-a', 'c-b'] }]]),
    )
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toEqual({ ok: true, data: { order: draft, warnings: [] } })
    expect(db.findCalls('payment_orders', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['idempotency_key', BASE.idempotencyKey],
    ])
    expect(rpcCalls()).toEqual([])
  })

  it('refuses a key another payment already used', async () => {
    db.setTable('payment_orders', { data: { ...CREATED, id: 'order-9', purpose: 'manual' } })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: false, code: 'PAYMENT_ORDERS_IDEMPOTENCY_MISMATCH' })
    expect(rpcCalls()).toEqual([])
  })

  it('refuses in a company whose supplier payments wait for an attest, as Ny betalning does', async () => {
    mock.attests.mockResolvedValue(true)
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toEqual({ ok: false, code: 'EXPENSE_BANK_PAYMENT_ATTEST_POLICY' })
    expect(rpcCalls()).toEqual([])
  })

  it('refuses when payments are off for the company, and in the sandbox', async () => {
    mock.door.mockResolvedValueOnce({ ok: false, reason: 'no_provider' })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: false, code: 'PAYMENTS_UNAVAILABLE' })
    mock.sandbox.mockResolvedValueOnce(true)
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'sandbox' } })
    expect(rpcCalls()).toEqual([])
  })

  it('refuses a date in the past and an empty selection', async () => {
    expect(await prepareExpensePayoutOrder(ctx, { ...BASE, executionDate: '2026-10-15' })).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'execution_date' },
    })
    expect(await prepareExpensePayoutOrder(ctx, { ...BASE, claimIds: [] })).toEqual({ ok: false, code: 'EXPENSE_PAYOUT_NO_CLAIMS' })
    expect(rpcCalls()).toEqual([])
  })

  it.each([
    ['a claim of another company or none', [claim('c-a')], 'EXPENSE_PAYOUT_CLAIMS_NOT_FOUND'],
    ['a claim already paid', [claim('c-a'), claim('c-b', { status: 'paid' })], 'EXPENSE_PAYOUT_ALREADY_PAID'],
    ["an owner's claim with no employee card", [claim('c-a'), claim('c-b', { employee_id: null, liability_account: '2893' })], 'EXPENSE_BANK_PAYMENT_NOT_AN_EMPLOYEE'],
    ['two people', [claim('c-a'), claim('c-b', { employee_id: 'emp-2' })], 'EXPENSE_PAYOUT_MIXED_CLAIMANTS'],
    ['two liability accounts', [claim('c-a'), claim('c-b', { liability_account: '2890' })], 'EXPENSE_PAYOUT_MIXED_LIABILITY'],
  ])('refuses %s', async (_label, rows, code) => {
    db.setTable('expense_claims', { data: rows })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: false, code })
    expect(rpcCalls()).toEqual([])
  })

  it('refuses a claim on a payslip, and one already in a live bank payment', async () => {
    mock.payslipLines.mockResolvedValueOnce(new Map([['c-b', { line_id: 'li-1', salary_run: null }]]))
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: false, code: 'EXPENSE_PAYOUT_ON_PAYSLIP', details: { claim_id: 'c-b' } })

    mock.bankPayments.mockResolvedValueOnce(
      new Map([['c-a', { payment_order_id: 'po-1', status: 'approved', requested_execution_date: '2026-10-19', matched_transaction_id: null }]]),
    )
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({
      ok: false,
      code: 'EXPENSE_BANK_PAYMENT_ALREADY_IN_PAYMENT',
      details: { claim_id: 'c-a', payment_order_id: 'po-1' },
    })
    expect(rpcCalls()).toEqual([])
  })

  it('refuses when the employee card has no account, or one that cannot be paid, naming the person', async () => {
    db.setTable('employees', { data: { ...EMPLOYEE, bank_account_number: null } })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({
      ok: false,
      code: 'EXPENSE_BANK_PAYMENT_EMPLOYEE_BANK_MISSING',
      details: { employee_id: 'emp-1', name: 'Anna Berg' },
    })

    db.setTable('employees', { data: { ...EMPLOYEE, clearing_number: '12', bank_account_number: '1' } })
    const invalid = await prepareExpensePayoutOrder(ctx, BASE)
    expect(invalid).toMatchObject({ ok: false, code: 'SALARY_RUN_BANK_PAYMENT_EMPLOYEE_BANK_INVALID' })
    expect(invalid.ok === false && invalid.messageSv).toContain('Anna Berg')
    expect(rpcCalls()).toEqual([])
  })

  it('refuses an account the company cannot pay from', async () => {
    mock.debtor.mockResolvedValueOnce({ ok: false, reason: 'not_sek' })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({
      ok: false,
      code: 'PAYMENT_ORDERS_ACCOUNT_NOT_PAYABLE',
      details: { reason: 'not_sek' },
    })
    expect(rpcCalls()).toEqual([])
  })

  it.each([
    ['already_in_payment', 'EXPENSE_BANK_PAYMENT_ALREADY_IN_PAYMENT'],
    ['not_an_employee', 'EXPENSE_BANK_PAYMENT_NOT_AN_EMPLOYEE'],
    ['mixed_liability', 'EXPENSE_PAYOUT_MIXED_LIABILITY'],
    ['on_payslip', 'EXPENSE_PAYOUT_ON_PAYSLIP'],
    ['employee_bank_missing', 'EXPENSE_BANK_PAYMENT_EMPLOYEE_BANK_MISSING'],
    ['idempotency_mismatch', 'PAYMENT_ORDERS_IDEMPOTENCY_MISMATCH'],
    ['something_new', 'UNKNOWN_ERROR'],
  ])('names the database refusal %s as %s', async (rpcCode, code) => {
    db.setTable('rpc:create_expense_payout_payment_order', { data: { ok: false, code: rpcCode } })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: false, code, details: { rpc_code: rpcCode } })
  })
})
