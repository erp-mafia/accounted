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
  attestsClaims: vi.fn(),
  blockedClaims: vi.fn(),
  debtor: vi.fn(),
  payslipLines: vi.fn(),
  bankPayments: vi.fn(),
  paidByOwn: vi.fn(),
  northmillEnabled: false,
  northmillDebtor: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
vi.mock('@/lib/payments/orders/switched-on', () => ({ openPaymentsDoor: (...a: unknown[]) => mock.door(...a) }))
vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: (...a: unknown[]) => mock.sandbox(...a) }))
vi.mock('@/lib/composition/payment-attest-gate', () => ({
  PAYMENT_ATTEST_GATE: {
    attestsSupplierInvoices: (...a: unknown[]) => mock.attests(...a),
    attestsExpenseClaims: (...a: unknown[]) => mock.attestsClaims(...a),
    blockedExpenseClaimIds: (...a: unknown[]) => mock.blockedClaims(...a),
  },
}))
vi.mock('@/lib/payments/northmill/provider', () => ({ northmillPaymentsEnabled: () => mock.northmillEnabled }))
vi.mock('@/lib/payments/northmill/debtor', () => ({ loadNorthmillDebtor: (...a: unknown[]) => mock.northmillDebtor(...a) }))
vi.mock('@/lib/payments/orders/debtor', () => ({ loadDebtor: (...a: unknown[]) => mock.debtor(...a) }))
vi.mock('@/lib/salary/expense-claim-payout-state', () => ({
  readPayslipLinesForClaims: (...a: unknown[]) => mock.payslipLines(...a),
  readLiveBankPaymentsForClaims: (...a: unknown[]) => mock.bankPayments(...a),
  readClaimsPaidByOwnVerifikat: (...a: unknown[]) => mock.paidByOwn(...a),
}))

import { prepareExpensePayoutOrder, releaseExpensePayoutClaims, type PrepareExpensePayoutInput } from '../bank-payment'

const COMPANY = 'company-1'
// A Friday: the earliest day the bank takes is Monday 2026-10-19.
const TODAY = '2026-10-16'
const DEBTOR = { iban: 'SE4550000000058398257466', bic: 'ESSESESS', currency: 'SEK' }
const CREATED = { id: 'order-1', purpose: 'expense_payout', status: 'draft', amount: 1446.5, payee_check: 'unchecked' }
/** CREATED as the database holds it: the account it leaves from, the message and the form's key. */
const DRAFT = { ...CREATED, cash_account_id: 'acct-1', reference: 'Utlägg', idempotency_key: '7d1b1f56-9a4e-4c6c-8a35-2f0f3f7a1e11' }

const claim = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  status: 'registered',
  employee_id: 'emp-1',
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
  mock.northmillEnabled = false
  mock.northmillDebtor.mockResolvedValue(null)
  mock.door.mockResolvedValue({ ok: true })
  mock.sandbox.mockResolvedValue(false)
  mock.attests.mockResolvedValue(false)
  mock.attestsClaims.mockResolvedValue(false)
  mock.blockedClaims.mockResolvedValue(new Set())
  mock.debtor.mockResolvedValue({ ok: true, debtor: DEBTOR })
  mock.payslipLines.mockResolvedValue(new Map())
  mock.bankPayments.mockResolvedValue(new Map())
  mock.paidByOwn.mockResolvedValue(new Map())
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

  it('makes no payment for a day further ahead than the bank takes', async () => {
    expect(await prepareExpensePayoutOrder(ctx, { ...BASE, executionDate: '2027-10-18' })).toEqual({
      ok: false,
      code: 'PAYMENT_DATE_TOO_FAR_AHEAD',
      details: { execution_date: '2027-10-18', latest_execution_date: '2027-10-15' },
    })
    expect(rpcCalls()).toEqual([])
  })

  it('answers a second send of the same form with the draft it made, although that draft now holds the claims', async () => {
    db.setTable('payment_orders', { data: DRAFT })
    db.setTable('payment_order_expense_claims', { data: [{ expense_claim_id: 'c-b' }, { expense_claim_id: 'c-a' }] })
    mock.bankPayments.mockResolvedValue(
      new Map([['c-a', { payment_order_id: 'order-1', status: 'draft', requested_execution_date: '2026-10-19', matched_transaction_id: null, claim_ids: ['c-a', 'c-b'] }]]),
    )
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toEqual({ ok: true, data: { order: DRAFT, warnings: [] } })
    expect(db.findCalls('payment_orders', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['idempotency_key', BASE.idempotencyKey],
    ])
    expect(db.findCalls('payment_order_expense_claims', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['payment_order_id', 'order-1'],
    ])
    expect(rpcCalls()).toEqual([])
  })

  it('answers that second send with its draft also once the day it asked for has passed', async () => {
    db.setTable('payment_orders', { data: DRAFT })
    db.setTable('payment_order_expense_claims', { data: [{ expense_claim_id: 'c-a' }, { expense_claim_id: 'c-b' }] })
    expect(await prepareExpensePayoutOrder(ctx, { ...BASE, executionDate: '2026-10-15' })).toEqual({ ok: true, data: { order: DRAFT, warnings: [] } })
    expect(rpcCalls()).toEqual([])
  })

  it.each([
    ['another payment', { data: { ...DRAFT, id: 'order-9', purpose: 'manual' } }, {}],
    ['another paying account', { data: DRAFT }, { cashAccountId: 'acct-2' }],
    ['another message', { data: DRAFT }, { message: 'Resa' }],
    ['other claims', { data: DRAFT }, { claimIds: ['c-a'] }],
  ])('refuses the key once it made %s: the first payment stands as it was made', async (_label, order, change) => {
    db.setTable('payment_orders', order)
    db.setTable('payment_order_expense_claims', { data: [{ expense_claim_id: 'c-a' }, { expense_claim_id: 'c-b' }] })
    expect(await prepareExpensePayoutOrder(ctx, { ...BASE, ...change })).toMatchObject({
      ok: false,
      code: 'EXPENSE_BANK_PAYMENT_ALREADY_CREATED',
      details: { payment_order_id: order.data.id },
    })
    expect(rpcCalls()).toEqual([])
  })

  it('answers two sends of the same form that crossed with the draft the first one made', async () => {
    // The first read of the key finds nothing; by the time the holds are read the first send's draft holds the claims.
    db.setTable('payment_orders', [{ data: null }, { data: DRAFT }])
    db.setTable('payment_order_expense_claims', { data: [{ expense_claim_id: 'c-a' }, { expense_claim_id: 'c-b' }] })
    mock.bankPayments.mockResolvedValue(
      new Map([['c-a', { payment_order_id: 'order-1', status: 'draft', requested_execution_date: '2026-10-19', matched_transaction_id: null, claim_ids: ['c-a', 'c-b'] }]]),
    )
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toEqual({ ok: true, data: { order: DRAFT, warnings: [] } })
    expect(rpcCalls()).toEqual([])
  })

  it('refuses in a company whose supplier payments wait for an attest, as Ny betalning does', async () => {
    mock.attests.mockResolvedValue(true)
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toEqual({ ok: false, code: 'EXPENSE_BANK_PAYMENT_ATTEST_POLICY' })
    expect(rpcCalls()).toEqual([])
  })

  it('pays attested utlägg where the attest policy attests utlägg too, and refuses one that waits for its attest', async () => {
    mock.attests.mockResolvedValue(true)
    mock.attestsClaims.mockResolvedValue(true)
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toEqual({ ok: true, data: { order: CREATED, warnings: [] } })
    expect(mock.blockedClaims).toHaveBeenCalledWith(ctx.supabase, COMPANY, ['c-a', 'c-b'])

    mock.blockedClaims.mockResolvedValue(new Set(['c-b']))
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toEqual({ ok: false, code: 'EXPENSE_CLAIM_AWAITS_ATTEST', details: { claim_id: 'c-b' } })
    expect(rpcCalls()).toHaveLength(1)
  })

  it('asks nothing about each claim where utlägg are not attested', async () => {
    await prepareExpensePayoutOrder(ctx, BASE)
    expect(mock.blockedClaims).not.toHaveBeenCalled()
  })

  it('refuses when payments are off for the company, and in the sandbox', async () => {
    mock.door.mockResolvedValueOnce({ ok: false, reason: 'no_provider' })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: false, code: 'PAYMENTS_UNAVAILABLE' })
    mock.sandbox.mockResolvedValueOnce(true)
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'sandbox' } })
    expect(rpcCalls()).toEqual([])
  })

  it("pays from a Northmill account when Northmill is the company's only way to pay through the bank", async () => {
    const source = { cash_account_id: 'acct-nm', updated_at: '2026-12-01 10:00:00+00', ledger_account: '1930', name: 'Företagskonto', bank_name: 'Northmill Bank', iban: null, clearing: '9751', account: '1234567', native_ocr: null }
    const nativeDebtor = { iban: '', bban: null, bic: '', name: 'Företagskonto', currency: 'SEK', bank_name: 'Northmill Bank', psu_type: 'business', northmill: source }
    mock.door.mockImplementation(async (_ctx: unknown, preferred?: string) =>
      preferred === 'northmill' ? { ok: true, provider: 'northmill' } : { ok: false, reason: 'no_provider' })

    // Without Northmill switched on the door stays closed.
    expect(await prepareExpensePayoutOrder(ctx, { ...BASE, cashAccountId: 'acct-nm' })).toEqual({ ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'no_provider' } })

    mock.northmillEnabled = true
    mock.northmillDebtor.mockResolvedValue({ ok: true, debtor: nativeDebtor })
    expect(await prepareExpensePayoutOrder(ctx, { ...BASE, cashAccountId: 'acct-nm' })).toMatchObject({ ok: true })
    // The Northmill source travels in the debtor snapshot: the database binds the order to Northmill from it.
    expect(rpcCalls()).toEqual([expect.objectContaining({ p_cash_account_id: 'acct-nm', p_debtor_snapshot: nativeDebtor })])
    expect(mock.debtor).not.toHaveBeenCalled()

    // Another bank's account of the same company has no provider to pay through.
    mock.northmillDebtor.mockResolvedValue(null)
    expect(await prepareExpensePayoutOrder(ctx, { ...BASE, idempotencyKey: undefined })).toEqual({ ok: false, code: 'PAYMENTS_UNAVAILABLE', details: { reason: 'no_provider' } })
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
    ["an owner's claim with no employee card", [claim('c-a'), claim('c-b', { employee_id: null })], 'EXPENSE_BANK_PAYMENT_NOT_AN_EMPLOYEE'],
    ['two people', [claim('c-a'), claim('c-b', { employee_id: 'emp-2' })], 'EXPENSE_PAYOUT_MIXED_CLAIMANTS'],
  ])('refuses %s', async (_label, rows, code) => {
    db.setTable('expense_claims', { data: rows })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: false, code })
    expect(rpcCalls()).toEqual([])
  })

  it('sends no money for a claim whose verifikat is not in the books, and pays one that only lacks the link', async () => {
    db.setTable('expense_claims', { data: [claim('c-a'), claim('c-b', { journal_entry_id: null })] })
    db.setTable('journal_entries', { data: null })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toEqual({
      ok: false,
      code: 'EXPENSE_CLAIM_KEPT_UNREAD',
      details: { expense_claim_id: 'c-b' },
    })
    expect(rpcCalls()).toEqual([])

    db.setTable('journal_entries', { data: { id: 'je-b', status: 'posted' } })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: true })
  })

  it('sends no money for a claim its own verifikat says the company paid, and names both', async () => {
    mock.paidByOwn.mockResolvedValueOnce(new Map([['c-b', 'je-b']]))
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({
      ok: false,
      code: 'EXPENSE_PAYOUT_ALREADY_PAID',
      details: { claim_id: 'c-b', journal_entry_id: 'je-b' },
      messageSv: expect.stringContaining('betalades med företagets pengar'),
    })
    expect(mock.paidByOwn).toHaveBeenCalledWith(ctx.supabase, COMPANY, ['c-a', 'c-b'])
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

    // A Swedbank clearing without its fifth digit, which the paying bank would refuse at the signing.
    db.setTable('employees', { data: { ...EMPLOYEE, clearing_number: '8327' } })
    const short = await prepareExpensePayoutOrder(ctx, BASE)
    expect(short).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_BANK_PAYMENT_EMPLOYEE_BANK_INVALID',
      messageEn: expect.stringMatching(/^Anna Berg: the clearing number starts with 8 but has only four digits/),
      details: { employees: [{ problem: 'clearing_fifth_digit' }] },
    })
    // An account at Handelsbanken with a zero in front of its nine digits.
    db.setTable('employees', { data: { ...EMPLOYEE, clearing_number: '6000', bank_account_number: '0123456789' } })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_BANK_PAYMENT_EMPLOYEE_BANK_INVALID',
      details: { employees: [{ problem: 'account_too_long' }] },
    })
    db.setTable('employees', { data: { ...EMPLOYEE, clearing_number: '8327' } })
    expect(rpcCalls()).toEqual([])
    // Danske Bank takes the first four digits, so it pays the same account.
    mock.debtor.mockResolvedValueOnce({ ok: true, debtor: { ...DEBTOR, bic: 'DABASESX' } })
    expect((await prepareExpensePayoutOrder(ctx, BASE)).ok).toBe(true)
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
    ['on_payslip', 'EXPENSE_PAYOUT_ON_PAYSLIP'],
    ['employee_bank_missing', 'EXPENSE_BANK_PAYMENT_EMPLOYEE_BANK_MISSING'],
    ['idempotency_mismatch', 'EXPENSE_BANK_PAYMENT_ALREADY_CREATED'],
    ['something_new', 'UNKNOWN_ERROR'],
  ])('names the database refusal %s as %s', async (rpcCode, code) => {
    db.setTable('rpc:create_expense_payout_payment_order', { data: { ok: false, code: rpcCode } })
    expect(await prepareExpensePayoutOrder(ctx, BASE)).toMatchObject({ ok: false, code, details: { rpc_code: rpcCode } })
  })
})

describe('releaseExpensePayoutClaims', () => {
  it('asks the database to let the claims go as the person, and answers which it let go', async () => {
    db.setTable('rpc:release_expense_payout_claims', { data: { ok: true, payment_order_id: 'order-1', claim_ids: ['c-a', 'c-b'] } })
    expect(await releaseExpensePayoutClaims(ctx, { orderId: 'order-1' })).toEqual({
      ok: true,
      data: { payment_order_id: 'order-1', claim_ids: ['c-a', 'c-b'] },
    })
    expect(db.findCalls('rpc:release_expense_payout_claims', 'rpc').map(([args]) => args)).toEqual([
      { p_company_id: COMPANY, p_payment_order_id: 'order-1', p_user_id: 'user-1' },
    ])
  })

  it.each([
    ['not_found', 'PAYMENT_ORDER_NOT_FOUND'],
    ['not_executed', 'EXPENSE_BANK_PAYMENT_RELEASE_NOT_EXECUTED'],
    ['already_released', 'EXPENSE_BANK_PAYMENT_RELEASE_NOTHING_HELD'],
    ['nothing_held', 'EXPENSE_BANK_PAYMENT_RELEASE_NOTHING_HELD'],
    ['something_new', 'UNKNOWN_ERROR'],
  ])('names the refusal %s as %s', async (rpcCode, code) => {
    db.setTable('rpc:release_expense_payout_claims', { data: { ok: false, code: rpcCode } })
    expect(await releaseExpensePayoutClaims(ctx, { orderId: 'order-1' })).toMatchObject({ ok: false, code, details: { rpc_code: rpcCode } })
  })

  it('throws what the database refused outright (no owner or admin role), for the route to answer', async () => {
    db.setTable('rpc:release_expense_payout_claims', { data: null, error: { code: '42501', message: 'unauthorized' } })
    await expect(releaseExpensePayoutClaims(ctx, { orderId: 'order-1' })).rejects.toMatchObject({ code: '42501' })
  })
})
