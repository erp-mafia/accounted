import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'
import { isOpenPaymentOrder, PAYMENT_ORDER_STATUSES, paymentOrderWaitsFor, UNSIGNED_PAYMENT_ORDER_STATUSES } from '../status'
import { readUnsignedPayments, summarizeUnsignedPayments } from '../unsigned-payments'

const COMPANY = 'company-1'

const order = (status: string, amount: number | string, day: string, currency = 'SEK') => ({
  status,
  amount,
  currency,
  requested_execution_date: day,
  provider_payment_id: null as string | null,
  provider_status_at: null as string | null,
  provider_not_found_at: null as string | null,
})

describe('paymentOrderWaitsFor: what an order waits for from a person (crm#1925)', () => {
  it('a prepared order waits for its approval, an approved one for its BankID signature', () => {
    expect(paymentOrderWaitsFor({ status: 'draft' })).toBe('approval')
    expect(paymentOrderWaitsFor({ status: 'approved' })).toBe('signature')
  })

  it('nothing once the order has gone to the bank, and nothing when it is closed', () => {
    for (const status of ['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed', 'rejected', 'cancelled', 'failed']) {
      expect(paymentOrderWaitsFor({ status })).toBeNull()
    }
  })

  it('the status list a read filters on is the same rule, for every status the table allows', () => {
    const listed: readonly string[] = UNSIGNED_PAYMENT_ORDER_STATUSES
    for (const status of PAYMENT_ORDER_STATUSES) {
      expect(paymentOrderWaitsFor({ status }) !== null).toBe(listed.includes(status))
    }
  })

  it('an order that waits is open all the same: it covers its invoice, which is why "open" never said that somebody is asked', () => {
    for (const status of UNSIGNED_PAYMENT_ORDER_STATUSES) expect(isOpenPaymentOrder({ status })).toBe(true)
  })
})

describe('summarizeUnsignedPayments: the facts of the Att göra row', () => {
  it('says nothing when no payment waits', () => {
    expect(summarizeUnsignedPayments([])).toBeNull()
    expect(summarizeUnsignedPayments([order('accepted', 1250, '2026-11-20'), order('cancelled', 400, '2026-11-18')])).toBeNull()
  })

  it('counts the ones to approve and the ones to sign together, with the earliest payment day and their sum', () => {
    // Two prepared by an agent, one a person approved and left unsigned.
    expect(
      summarizeUnsignedPayments([
        order('draft', '12500.00', '2026-11-27'),
        order('draft', '3999.50', '2026-11-20'),
        order('approved', 800.25, '2026-11-24'),
      ]),
    ).toEqual({ count: 3, to_approve: 2, next_date: '2026-11-20', amount: 17299.75, currency: 'SEK' })
  })

  it('has nothing to approve when every payment is approved already', () => {
    expect(summarizeUnsignedPayments([order('approved', 100, '2026-11-20'), order('approved', 200, '2026-11-19')])).toEqual({
      count: 2,
      to_approve: 0,
      next_date: '2026-11-19',
      amount: 300,
      currency: 'SEK',
    })
  })

  it('sums to the öre: 0.10 + 0.20 is 0.30', () => {
    expect(summarizeUnsignedPayments([order('draft', 0.1, '2026-11-20'), order('draft', 0.2, '2026-11-20')])?.amount).toBe(0.3)
  })

  it('gives no sum across currencies, and still counts every payment', () => {
    expect(summarizeUnsignedPayments([order('draft', 100, '2026-11-20'), order('approved', 50, '2026-11-21', 'EUR')])).toEqual({
      count: 2,
      to_approve: 1,
      next_date: '2026-11-20',
      amount: null,
      currency: null,
    })
  })

  it('leaves out an order of any other status that a caller passes along', () => {
    expect(summarizeUnsignedPayments([order('draft', 100, '2026-11-25'), order('submitted', 900, '2026-11-01')])).toEqual({
      count: 1,
      to_approve: 1,
      next_date: '2026-11-25',
      amount: 100,
      currency: 'SEK',
    })
  })
})

describe('readUnsignedPayments', () => {
  it('reads the company\'s draft and approved orders of every purpose', async () => {
    const db = createTableMockSupabase({ payment_orders: { data: [order('draft', 1500, '2026-11-20'), order('approved', 500, '2026-11-18')] } })

    expect(await readUnsignedPayments(db.supabase as unknown as SupabaseClient, COMPANY)).toEqual({
      count: 2,
      to_approve: 1,
      next_date: '2026-11-18',
      amount: 2000,
      currency: 'SEK',
    })
    // Submitted ones too: one the bank holds unsigned waits for Signera igen.
    expect(db.findCall('payment_orders', 'in')).toEqual(['status', ['draft', 'approved', 'submitted']])
    // The company and nothing else: no purpose filter, a skattekonto or salary payment nobody signed waits too.
    expect(db.findCalls('payment_orders', 'eq')).toEqual([['company_id', COMPANY]])
    // What tells a salary that has left the bank reads all of these.
    const columns = String(db.findCall('payment_orders', 'select')?.[0]).split(', ')
    expect(columns).toEqual(expect.arrayContaining(['id', 'salary_run_id', 'employee_id', 'cash_account_id', 'requested_execution_date', 'created_at']))
  })

  it('reads past the first page, which may hold nothing but salaries that have left', async () => {
    const waiting = Array.from({ length: 1001 }, () => order('approved', 1, '2026-11-20'))
    const db = createTableMockSupabase({
      payment_orders: (chain) => {
        const [from, to] = chain.find(({ method }) => method === 'range')!.args as [number, number]
        return { data: waiting.slice(from, to + 1) }
      },
    })
    expect(await readUnsignedPayments(db.supabase as unknown as SupabaseClient, COMPANY)).toMatchObject({ count: 1001 })
  })

  it('counts a payment left at the bank unsigned for Signera igen, and no other submitted one', async () => {
    const atBank = (amount: number, signing: string, overrides: Record<string, unknown> = {}) => ({
      ...order('submitted', amount, '2026-11-20'), purpose: 'supplier_invoice', provider_payment_id: 'op-1', outcome_unknown_at: null, batch_id: 'batch-1', signing: { status: signing }, ...overrides,
    })
    const read = async (...orders: unknown[]) => {
      const db = createTableMockSupabase({ payment_orders: { data: orders } })
      return readUnsignedPayments(db.supabase as unknown as SupabaseClient, COMPANY)
    }
    expect(await read(atBank(100, 'created'), atBank(200, 'created', { purpose: 'salary' }))).toMatchObject({ count: 2, to_approve: 0, amount: 300 })
    // In somebody's BankID, in a signing that stopped (payment_failed says so), or with an answer nobody knows.
    expect(await read(atBank(100, 'awaiting_signature'), atBank(200, 'failed'), atBank(300, 'created', { outcome_unknown_at: '2026-11-19T08:00:00Z' }))).toBeNull()
    // The bank does not find it: a person looks in the online bank first (unheard-payments.ts).
    const lost = { provider_status_at: '2026-11-19T08:00:00Z', provider_not_found_at: '2026-11-19T08:15:00Z' }
    expect(await read(atBank(100, 'created', lost))).toBeNull()
    expect(await read(atBank(100, 'created', { ...lost, provider_status_at: '2026-11-19T08:30:00Z' }))).toMatchObject({ count: 1 })
    // Nor one that may be signed already, with such a payment or with a signed one (maybe-signed.ts).
    for (const beside of [{ ...lost, status: 'accepted' }, { status: 'accepted', signed_at: '2026-11-19T08:00:00Z' }]) {
      expect(await read(atBank(100, 'created'), atBank(200, 'signed', { id: 'beside', ...beside }))).toBeNull()
      expect(await read(atBank(100, 'created'), atBank(200, 'signed', { id: 'beside', ...beside, batch_id: 'batch-2' }))).toMatchObject({ count: 1, amount: 100 })
    }
    // The skattekonto's own row asks for the money again.
    expect(await read(atBank(100, 'created', { purpose: 'skattekonto' }))).toBeNull()
    expect(await read({ ...order('approved', 50, '2026-11-20'), purpose: 'skattekonto' })).toMatchObject({ count: 1 })
  })

  it('answers null when nothing waits', async () => {
    const db = createTableMockSupabase({ payment_orders: { data: [] } })
    expect(await readUnsignedPayments(db.supabase as unknown as SupabaseClient, COMPANY)).toBeNull()
  })

  describe('a salary that has left the bank another way', () => {
    const PAYDAY = '2026-10-25'
    const salary = (id: string, amount: number, overrides: Record<string, unknown> = {}) => ({
      ...order('approved', amount, '2026-10-23'),
      id,
      salary_run_id: 'run-1',
      employee_id: `emp-${id}`,
      cash_account_id: 'acct-1',
      created_at: '2026-10-20T08:00:00Z',
      ...overrides,
    })
    const run = (overrides: Record<string, unknown> = {}) => ({
      id: 'run-1', status: 'approved', payment_date: PAYDAY, payment_file_generated_at: null, salary_entry_id: null, ...overrides,
    })
    const debit = (amount: number, overrides: Record<string, unknown> = {}) => ({
      id: 'tx-1', date: '2026-10-23', value_date: '2026-10-23', amount: -amount, currency: 'SEK', cash_account_id: 'acct-1', journal_entry_id: null, is_ignored: false, ...overrides,
    })
    const read = ({ transactions = { data: [] }, ...tables }: Record<string, TableMockResult>) => {
      // Every bank row here is open, booked on nothing, and none of them has come back (the second read).
      const db = createTableMockSupabase({ open_bank_rows: transactions, transactions: [transactions, { data: [] }], ...tables })
      return readUnsignedPayments(db.supabase as unknown as SupabaseClient, COMPANY)
    }

    it('is not asked for when its amount has left the account, and the rest still are', async () => {
      const orders = [salary('a', 28291), order('approved', 500, '2026-10-24')]
      expect(await read({ payment_orders: { data: orders }, salary_runs: { data: [run()] }, transactions: { data: [debit(28291)] } })).toEqual({
        count: 1,
        to_approve: 0,
        next_date: '2026-10-24',
        amount: 500,
        currency: 'SEK',
      })
    })

    it('is asked for when only its run says so: booking marks a run paid while its payments wait for their BankID', async () => {
      const booked = run({ status: 'booked', payment_file_generated_at: '2026-10-19T12:00:00Z' })
      const orders = [salary('a', 28291), salary('b', 28000, { status: 'draft' })]
      expect(await read({ payment_orders: { data: orders }, salary_runs: { data: [booked] }, transactions: { data: [] } })).toMatchObject({ count: 2, to_approve: 1 })
    })

    it('is asked for, both of them, when one row left and two employees have the same net pay', async () => {
      const both = [salary('a', 28291), salary('b', 28291)]
      expect(await read({ payment_orders: { data: both }, salary_runs: { data: [run()] }, transactions: { data: [debit(28291)] } })).toMatchObject({ count: 2, amount: 56582 })
    })

    it('is asked for when what looks paid cannot be read: a salary nobody signed is never silent', async () => {
      const failed = { data: null, error: { message: 'boom', code: '500' } }
      expect(await read({ payment_orders: { data: [salary('a', 28291)] }, salary_runs: failed })).toMatchObject({ count: 1 })
    })
  })

  it('throws on a failed read, for the worklist to soft-fail', async () => {
    const db = createTableMockSupabase({ payment_orders: { data: null, error: { message: 'boom', code: '500' } } })
    await expect(readUnsignedPayments(db.supabase as unknown as SupabaseClient, COMPANY)).rejects.toMatchObject({ message: 'boom' })
  })
})
