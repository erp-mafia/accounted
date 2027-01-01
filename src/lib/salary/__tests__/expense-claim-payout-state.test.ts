/**
 * Which expense claims wait for a payout of their own (crm#1942):
 * lib/salary/expense-claim-payout-state.ts. A claim on a payslip line stays
 * 'registered' until the salary run is booked, and must not read as owed.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  bankPaymentLetsBankRowPay,
  listExpenseClaimsAwaitingPayout,
  readLiveBankPaymentsForClaims,
  readPayslipLinesForClaims,
  withExpenseClaimPayoutState,
} from '../expense-claim-payout-state'

const COMPANY = 'company-1'
const RUN = 'run-1'

const { supabase, enqueue, enqueueMany, reset, findCall, findCalls } = createQueuedMockSupabase()
const sb = supabase as never

beforeEach(() => {
  reset()
  vi.clearAllMocks()
})

/** A payslip line that repays `claimId`, as PostgREST embeds its run. */
function payslipLine(claimId: string, run: Record<string, unknown> = {}) {
  return {
    id: `line-${claimId}`,
    source_expense_claim_id: claimId,
    salary_run_employee: {
      salary_run: {
        id: RUN,
        status: 'draft',
        period_year: 2026,
        period_month: 6,
        payment_date: '2026-06-25',
        ...run,
      },
    },
  }
}

/** A row of expense_claim_bank_payments: one claim and the live payment that pays it. */
const livePayment = (claimId: string, orderId: string, overrides: Record<string, unknown> = {}) => ({
  expense_claim_id: claimId,
  payment_order_id: orderId,
  status: 'approved',
  requested_execution_date: '2026-06-25',
  matched_transaction_id: null,
  claim_ids: [claimId],
  ...overrides,
})

const claim = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  employee_id: 'emp-1',
  claimant_name: 'Anna Berg',
  description: 'Kabel',
  expense_date: '2026-06-01',
  amount_sek: 100,
  liability_account: '2820',
  ...overrides,
})

describe('readPayslipLinesForClaims', () => {
  it('answers the salary run of each claim on a payslip and nothing for the others', async () => {
    enqueue({ data: [payslipLine('c-a')] })

    const lines = await readPayslipLinesForClaims(sb, COMPANY, ['c-a', 'c-b'])

    expect([...lines.keys()]).toEqual(['c-a'])
    expect(lines.get('c-a')).toEqual({
      line_id: 'line-c-a',
      salary_run: { salary_run_id: RUN, status: 'draft', period_year: 2026, period_month: 6, payment_date: '2026-06-25' },
    })
    expect(findCall('salary_line_items', 'eq')).toEqual(['company_id', COMPANY])
    expect(findCall('salary_line_items', 'in')).toEqual(['source_expense_claim_id', ['c-a', 'c-b']])
  })

  it('reads an embed that arrives as a one-row array', async () => {
    const line = payslipLine('c-a')
    enqueue({
      data: [{ ...line, salary_run_employee: [{ salary_run: [line.salary_run_employee.salary_run] }] }],
    })
    const lines = await readPayslipLinesForClaims(sb, COMPANY, ['c-a'])
    expect(lines.get('c-a')?.salary_run?.salary_run_id).toBe(RUN)
  })

  it('counts a line as scheduled even when its run row could not be read', async () => {
    enqueue({ data: [{ id: 'line-1', source_expense_claim_id: 'c-a', salary_run_employee: null }] })
    const lines = await readPayslipLinesForClaims(sb, COMPANY, ['c-a'])
    expect(lines.get('c-a')).toEqual({ line_id: 'line-1', salary_run: null })
  })

  it('asks once per 100 distinct ids, so a long list never overruns the URL', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `c-${i}`)
    await readPayslipLinesForClaims(sb, COMPANY, [...ids, 'c-0', 'c-1'])
    expect(findCalls('salary_line_items', 'in').map((args) => (args[1] as string[]).length)).toEqual([100, 100, 50])
  })

  it('reads nothing for no ids', async () => {
    expect((await readPayslipLinesForClaims(sb, COMPANY, [])).size).toBe(0)
    expect(findCalls('salary_line_items', 'select')).toEqual([])
  })

  it('throws when the read fails: a missing answer must never read as "on no payslip"', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(readPayslipLinesForClaims(sb, COMPANY, ['c-a'])).rejects.toThrow('boom')
  })
})

describe('withExpenseClaimPayoutState', () => {
  it('a registered claim on no payslip waits for a payout; one on a draft run does not and names the run', async () => {
    enqueue({ data: [payslipLine('c-run')] })

    const claims = await withExpenseClaimPayoutState(sb, COMPANY, [
      { id: 'c-open', status: 'registered' },
      { id: 'c-run', status: 'registered' },
      { id: 'c-paid', status: 'paid' },
    ])

    expect(claims).toEqual([
      { id: 'c-open', status: 'registered', awaits_payout: true, salary_run: null, bank_payment: null, without_debt: false, paid_by_own_entry_id: null },
      {
        id: 'c-run',
        status: 'registered',
        awaits_payout: false,
        salary_run: { salary_run_id: RUN, status: 'draft', period_year: 2026, period_month: 6, payment_date: '2026-06-25' },
        bank_payment: null,
        without_debt: false,
        paid_by_own_entry_id: null,
      },
      { id: 'c-paid', status: 'paid', awaits_payout: false, salary_run: null, bank_payment: null, without_debt: false, paid_by_own_entry_id: null },
    ])
    // Only registered claims are looked up: a paid one waits for nothing.
    expect(findCall('salary_line_items', 'in')).toEqual(['source_expense_claim_id', ['c-open', 'c-run']])
  })

  it.each(['review', 'approved', 'paid', 'booked'])(
    'a registered claim on a %s run is still not offered for a payout',
    async (status) => {
      enqueue({ data: [payslipLine('c-run', { status })] })
      const [state] = await withExpenseClaimPayoutState(sb, COMPANY, [{ id: 'c-run', status: 'registered' }])
      expect(state.awaits_payout).toBe(false)
      expect(state.salary_run?.status).toBe(status)
    },
  )

  it('reads no payslip lines when no claim is registered', async () => {
    const claims = await withExpenseClaimPayoutState(sb, COMPANY, [{ id: 'c-paid', status: 'paid' }])
    expect(claims).toEqual([
      { id: 'c-paid', status: 'paid', awaits_payout: false, salary_run: null, bank_payment: null, without_debt: false, paid_by_own_entry_id: null },
    ])
    expect(findCalls('salary_line_items', 'select')).toEqual([])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('a registered claim in a live bank payment waits for no payout and names the payment', async () => {
    enqueueMany([
      { data: [] }, // on no payslip
      { data: [livePayment('c-bank', 'po-1')] },
    ])
    const claims = await withExpenseClaimPayoutState(sb, COMPANY, [
      { id: 'c-open', status: 'registered' },
      { id: 'c-bank', status: 'registered' },
    ])
    expect(claims.map((c) => [c.id, c.awaits_payout, c.bank_payment?.payment_order_id ?? null])).toEqual([
      ['c-open', true, null],
      ['c-bank', false, 'po-1'],
    ])
  })
})

describe('a claim without a standing verifikat', () => {
  const rows = [
    { ...claim('c-booked'), status: 'registered', journal_entry_id: 'je-1', entry: { status: 'posted' } },
    { ...claim('c-reversed'), status: 'registered', journal_entry_id: 'je-2', entry: { status: 'reversed' } },
    { ...claim('c-gone'), status: 'registered', journal_entry_id: null, entry: null },
    { ...claim('c-unlinked'), status: 'registered', journal_entry_id: null, entry: null },
  ]
  const onlyUnlinkedIsBooked = { data: [{ source_id: 'c-unlinked' }] }

  it('is not owed: the lists say so, and one that only lost its link is still owed', async () => {
    enqueueMany([{ data: [] }, { data: [] }, onlyUnlinkedIsBooked])
    const claims = await withExpenseClaimPayoutState(sb, COMPANY, rows)
    expect(claims.map((c) => [c.id, c.awaits_payout, c.without_debt])).toEqual([
      ['c-booked', true, false],
      ['c-reversed', false, true],
      ['c-gone', false, true],
      ['c-unlinked', true, false],
    ])
    // Only the claims without a link are looked up, in this company, among posted verifikat.
    expect(findCall('journal_entries', 'in')).toEqual(['source_id', ['c-gone', 'c-unlinked']])
    expect(findCalls('journal_entries', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['source_type', 'expense_claim'],
      ['status', 'posted'],
    ])
  })

  it('is left out of Att göra and every payout list', async () => {
    enqueueMany([{ data: rows }, { data: [] }, { data: [] }, onlyUnlinkedIsBooked])
    expect((await listExpenseClaimsAwaitingPayout(sb, COMPANY)).map((c) => c.id)).toEqual(['c-booked', 'c-unlinked'])
  })

  it('throws when the verifikat cannot be read: a missing answer must never read as "not owed"', async () => {
    enqueueMany([{ data: rows }, { data: [] }, { data: [] }, { error: { message: 'boom' } }])
    await expect(listExpenseClaimsAwaitingPayout(sb, COMPANY)).rejects.toThrow('boom')
  })
})

// The company paid the purchase itself, and the verifikat was corrected to say so.
describe('a claim its own verifikat pays', () => {
  const registered = (id: string) => ({ ...claim(id), status: 'registered', journal_entry_id: `je-${id}`, entry: { status: 'posted' } })
  const ownPays = (...ids: string[]) => ({ data: ids.map((id) => ({ expense_claim_id: id, journal_entry_id: `je-${id}` })) })

  it('is not owed, and the lists name the verifikat that closes it', async () => {
    enqueueMany([{ data: [] }, { data: [] }, ownPays('c-own')])
    const claims = await withExpenseClaimPayoutState(sb, COMPANY, [registered('c-owed'), registered('c-own')])
    expect(claims.map((c) => [c.id, c.awaits_payout, c.without_debt, c.paid_by_own_entry_id])).toEqual([
      ['c-owed', true, false, null],
      ['c-own', false, false, 'je-c-own'],
    ])
    // Which claims these are is the database's one answer (expense_claims_paid_by_own_verifikat).
    expect(supabase.rpc).toHaveBeenCalledWith('expense_claims_paid_by_own_verifikat', { p_company_id: COMPANY, p_claim_ids: ['c-owed', 'c-own'] })
  })

  it('is left to the payslip or the bank payment that has it', async () => {
    enqueueMany([{ data: [payslipLine('c-run')] }, { data: [livePayment('c-bank', 'po-1')] }, ownPays('c-run', 'c-bank')])
    const claims = await withExpenseClaimPayoutState(sb, COMPANY, [registered('c-run'), registered('c-bank')])
    expect(claims.map((c) => [c.awaits_payout, c.paid_by_own_entry_id])).toEqual([[false, null], [false, null]])
  })

  it('is left out of Att göra and every payout list', async () => {
    enqueueMany([{ data: [registered('c-owed'), registered('c-own')] }, { data: [] }, { data: [] }, ownPays('c-own')])
    expect((await listExpenseClaimsAwaitingPayout(sb, COMPANY)).map((c) => c.id)).toEqual(['c-owed'])
  })

  it('throws when it cannot be read: a missing answer must never read as "owed"', async () => {
    enqueueMany([{ data: [registered('c-own')] }, { data: [] }, { data: [] }, { error: { message: 'boom' } }])
    await expect(listExpenseClaimsAwaitingPayout(sb, COMPANY)).rejects.toThrow('boom')
  })
})

describe('readLiveBankPaymentsForClaims', () => {
  it('answers the live payment of each held claim, with all the claims it pays, from the database function', async () => {
    enqueue({ data: [livePayment('c-a', 'po-1', { status: 'accepted', matched_transaction_id: 'tx-1', claim_ids: ['c-a', 'c-z'] })] })
    const payments = await readLiveBankPaymentsForClaims(sb, COMPANY, ['c-a', 'c-b', 'c-a'])
    expect([...payments.keys()]).toEqual(['c-a'])
    expect(payments.get('c-a')).toEqual({
      payment_order_id: 'po-1',
      status: 'accepted',
      requested_execution_date: '2026-06-25',
      matched_transaction_id: 'tx-1',
      claim_ids: ['c-a', 'c-z'],
    })
    // Which payments hold their claims is the database's one definition (expense_payout_holds_claims).
    expect(supabase.rpc).toHaveBeenCalledWith('expense_claim_bank_payments', { p_company_id: COMPANY, p_claim_ids: ['c-a', 'c-b'] })
  })

  it('reads nothing for no ids', async () => {
    expect((await readLiveBankPaymentsForClaims(sb, COMPANY, [])).size).toBe(0)
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('reads a long list in parts of 100 ids, so no hold falls past the row cap', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `c-${i}`)
    enqueueMany([{ data: [livePayment('c-7', 'po-1')] }, { data: [livePayment('c-140', 'po-2')] }])
    const payments = await readLiveBankPaymentsForClaims(sb, COMPANY, ids)
    expect([...payments.keys()]).toEqual(['c-7', 'c-140'])
    expect((supabase.rpc as ReturnType<typeof vi.fn>).mock.calls.map(([, args]) => (args as { p_claim_ids: string[] }).p_claim_ids.length)).toEqual([
      100, 50,
    ])
  })

  it('throws when the read fails: a missing answer must never read as "in no payment"', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(readLiveBankPaymentsForClaims(sb, COMPANY, ['c-a'])).rejects.toThrow('boom')
  })
})

describe('listExpenseClaimsAwaitingPayout', () => {
  it('lists the registered claims of the company, less the ones on a payslip or in a bank payment', async () => {
    enqueueMany([
      { data: [claim('c-a'), claim('c-b', { expense_date: '2026-06-03' }), claim('c-owner', { employee_id: null, liability_account: '2893' })] },
      { data: [payslipLine('c-a')] }, // c-a sits on a draft salary run
      { data: [livePayment('c-b', 'po-1')] }, // c-b is in a bank payment
    ])

    const open = await listExpenseClaimsAwaitingPayout(sb, COMPANY)

    expect(open.map((c) => c.id)).toEqual(['c-owner'])
    expect(findCalls('expense_claims', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['status', 'registered'],
    ])
    expect(findCalls('expense_claims', 'order').map((args) => args[0])).toEqual(['expense_date', 'id'])
  })

  it('narrows to one employee when asked', async () => {
    enqueueMany([{ data: [claim('c-a')] }, { data: [] }])
    await listExpenseClaimsAwaitingPayout(sb, COMPANY, { employeeId: 'emp-1' })
    expect(findCalls('expense_claims', 'eq')).toContainEqual(['employee_id', 'emp-1'])
  })

  it('reads no payslip lines when nothing is registered', async () => {
    enqueue({ data: [] })
    expect(await listExpenseClaimsAwaitingPayout(sb, COMPANY)).toEqual([])
    expect(findCalls('salary_line_items', 'select')).toEqual([])
  })

  it('throws when the claims cannot be read', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(listExpenseClaimsAwaitingPayout(sb, COMPANY)).rejects.toThrow('boom')
  })
})

describe('bankPaymentLetsBankRowPay', () => {
  const executed = { status: 'executed' as const, matched_transaction_id: 'tx-own', claim_ids: ['c-a', 'c-b'] }

  it("lets the payment's own linked debit book all of its claims together", () => {
    expect(bankPaymentLetsBankRowPay(executed, 'tx-own')).toBe(true)
    expect(bankPaymentLetsBankRowPay(executed, 'tx-own', ['c-b', 'c-a'])).toBe(true)
  })

  it('refuses a payout with no row, another row, part of the payment and a claim beside it', () => {
    expect(bankPaymentLetsBankRowPay(executed, null)).toBe(false)
    expect(bankPaymentLetsBankRowPay(executed, 'tx-other')).toBe(false)
    expect(bankPaymentLetsBankRowPay(executed, 'tx-own', ['c-a'])).toBe(false)
    expect(bankPaymentLetsBankRowPay(executed, 'tx-own', ['c-a', 'c-b', 'c-c'])).toBe(false)
  })

  it('refuses any row before the bank has paid, and while no debit is linked: the release lets those claims go', () => {
    for (const status of ['draft', 'approved', 'accepted'] as const) {
      expect(bankPaymentLetsBankRowPay({ ...executed, status }, 'tx-own')).toBe(false)
    }
    expect(bankPaymentLetsBankRowPay({ ...executed, matched_transaction_id: null }, 'tx-any')).toBe(false)
  })
})
