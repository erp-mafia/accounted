import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import type { OperationContext } from '@/lib/operations/types'

const mock = vi.hoisted(() => ({ service: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.service }))

import { answerEarlierPay, readEarlierPay } from '../earlier-pay'

const COMPANY = 'company-1'
type Row = Record<string, unknown>

const run = (id: string, corrects_run_id: string | null, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, status: 'corrected', corrects_run_id, payment_date: '2026-10-25', payment_file_generated_at: null, salary_entry_id: null, ...overrides,
})
const pay = (runId: string, name: string, net: number): Row => ({
  id: `${runId}-${name}`, company_id: COMPANY, salary_run_id: runId, employee_id: `emp-${name}`, net_salary: net, tax_withheld: 9000, tax_withheld_override: null,
  employee: { first_name: name, last_name: 'Berg' },
})
const order = (id: string, name: string, status: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, purpose: 'salary', salary_run_id: 'run-0', employee_id: `emp-${name}`, status, amount: '30000.00', currency: 'SEK', cash_account_id: 'acct-1',
  requested_execution_date: '2026-10-23', cancelled_by: null, provider_payment_id: `op-${id}`, provider_error_code: null, matched_transaction_id: null, outcome_unknown_at: null, signed_at: null,
  created_at: '2026-10-22T08:00:00Z', updated_at: '2026-10-22T22:30:00Z', ...overrides,
})

/** run-1 corrects run-0, which paid Anna, Bertil and Cecilia through the bank; the payments say what became of it. */
const books = (orders: Row[], { debits = [], events = [] }: { debits?: Row[]; events?: Row[] } = {}) => {
  const names = ['Anna', 'Bertil', 'Cecilia']
  return createRowsMockSupabase({
    salary_runs: [run('run-0', null), run('run-1', 'run-0', { status: 'approved' })],
    salary_run_employees: names.flatMap((name) => [pay('run-0', name, 30000), pay('run-1', name, 31000)]),
    payment_orders: orders,
    payment_order_events: events,
    transactions: debits,
    open_bank_rows: debits,
  })
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
const ctxOf = (db: { supabase: unknown }) => ({ supabase: db.supabase, companyId: COMPANY, userId: 'user-1', log }) as unknown as OperationContext

beforeEach(() => {
  vi.clearAllMocks()
  mock.service = null
})

describe('readEarlierPay', () => {
  it('lists by name the salaries whose payment ended, how and when, and names the payments the bank has not made yet', async () => {
    const db = books([
      order('o-b', 'Bertil', 'cancelled', { cancelled_by: 'user-1' }),
      order('o-a', 'Anna', 'rejected', { provider_error_code: 'FORMAT_ERROR' }),
      order('o-c', 'Cecilia', 'accepted'),
    ])
    expect(await readEarlierPay(ctxOf(db), 'run-1')).toEqual({
      ended: [
        // 22:30 UTC is the day after in Stockholm.
        { payment_order_id: 'o-a', employee_id: 'emp-Anna', name: 'Anna Berg', amount: 30000, refused: true, ended_on: '2026-10-23', left_account_on: null, answer: null },
        { payment_order_id: 'o-b', employee_id: 'emp-Bertil', name: 'Bertil Berg', amount: 30000, refused: false, ended_on: '2026-10-23', left_account_on: null, answer: null },
      ],
      open: [{ payment_order_id: 'o-c', employee_id: 'emp-Cecilia', name: 'Cecilia Berg', amount: 30000 }],
    })
  })

  it('tells the day the exact amount left the company, from another account too, and gives the answer that was given', async () => {
    const debits = [{ id: 'tx-1', company_id: COMPANY, date: '2026-10-24', value_date: '2026-10-24', amount: -30000, currency: 'SEK', cash_account_id: 'acct-2', journal_entry_id: null, is_ignored: false, invoice_id: null, supplier_invoice_id: null }]
    const events = [{ id: 'e-1', company_id: COMPANY, payment_order_id: 'o-a', event_type: 'paid_elsewhere', occurred_at: '2026-10-26T08:00:00Z', detail: { salary_run_id: 'run-1' } }]
    const known = await readEarlierPay(ctxOf(books([order('o-a', 'Anna', 'rejected')], { debits, events })), 'run-1')
    expect(known?.ended).toEqual([expect.objectContaining({ left_account_on: '2026-10-24', answer: 'paid_elsewhere' })])
  })

  it('still asks when what the bank rows say cannot be read', async () => {
    const asked = [expect.objectContaining({ payment_order_id: 'o-a', left_account_on: null })]
    const unread = { data: null, error: { message: 'timeout' } }
    const db = books([order('o-a', 'Anna', 'rejected')])
    db.setTable('transactions', unread)
    expect((await readEarlierPay(ctxOf(db), 'run-1'))?.ended).toEqual(asked)
    // Nor the runs, read in a list for it: each run read by id is the correction and its chain.
    db.setTable('salary_runs', (calls) => {
      const id = calls.find(({ method, args }) => method === 'eq' && args[0] === 'id')?.args[1]
      return id ? { data: { id, corrects_run_id: id === 'run-1' ? 'run-0' : null, payment_file_generated_at: null } } : unread
    })
    expect((await readEarlierPay(ctxOf(db), 'run-1'))?.ended).toEqual(asked)
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('has nothing to ask of an ordinary run nor of one whose salaries were paid, and finds no run of another company', async () => {
    const db = books([order('o-a', 'Anna', 'executed')])
    expect(await readEarlierPay(ctxOf(db), 'run-0')).toEqual({ ended: [], open: [] })
    expect(await readEarlierPay(ctxOf(db), 'run-1')).toEqual({ ended: [], open: [] })
    expect(await readEarlierPay({ ...ctxOf(db), companyId: 'company-2' }, 'run-1')).toBeNull()
  })
})

describe('answerEarlierPay', () => {
  const answered = (result: unknown) => {
    const service = createTableMockSupabase({ 'rpc:answer_earlier_salary_pay': { data: result } })
    mock.service = service.supabase
    return () => service.findCall('rpc:answer_earlier_salary_pay', 'rpc')?.[0]
  }

  it('writes the answer through the database function, as the person, and gives it back', async () => {
    const wrote = answered({ ok: true })
    const db = books([order('o-a', 'Anna', 'rejected'), order('o-b', 'Bertil', 'rejected')])
    const outcome = await answerEarlierPay(ctxOf(db), { salaryRunId: 'run-1', paymentOrderIds: ['o-a'], answer: 'not_paid' })
    expect(outcome).toMatchObject({ ok: true, data: { ended: [{ payment_order_id: 'o-a', answer: 'not_paid' }, { payment_order_id: 'o-b', answer: null }] } })
    expect(wrote()).toEqual({ p_company_id: COMPANY, p_salary_run_id: 'run-1', p_payment_order_ids: ['o-a'], p_answer: 'not_paid', p_user_id: 'user-1' })
  })

  it('takes no answer about a payment that is not over or not of the runs it replaces, and finds no run of another company', async () => {
    const wrote = answered({ ok: true })
    const db = books([order('o-a', 'Anna', 'accepted'), order('o-x', 'Anna', 'rejected', { salary_run_id: 'run-9' })])
    for (const id of ['o-a', 'o-x']) {
      expect(await answerEarlierPay(ctxOf(db), { salaryRunId: 'run-1', paymentOrderIds: [id], answer: 'not_paid' })).toEqual({ ok: false, code: 'PAYMENT_ORDER_NOT_FOUND' })
    }
    const elsewhere = { ...ctxOf(db), companyId: 'company-2' }
    expect(await answerEarlierPay(elsewhere, { salaryRunId: 'run-1', paymentOrderIds: ['o-a'], answer: 'not_paid' })).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    expect(wrote()).toBeUndefined()
  })

  it('says who has a payment that rests on the other answer, and what to do about it', async () => {
    answered({ ok: false, code: 'in_payment', details: { employees: [{ employee_id: 'emp-Anna', name: 'Anna Berg' }] } })
    const db = books([order('o-a', 'Anna', 'rejected')])
    const answer = (said: 'not_paid' | 'paid_elsewhere') => answerEarlierPay(ctxOf(db), { salaryRunId: 'run-1', paymentOrderIds: ['o-a'], answer: said })
    expect(await answer('not_paid')).toMatchObject({
      ok: false,
      code: 'SALARY_RUN_EARLIER_PAY_IN_PAYMENT',
      messageSv: expect.stringMatching(/betalning till Anna Berg på bara skillnaden\. Avbryt den/),
      messageEn: expect.stringMatching(/payment to Anna Berg of only the difference\. Cancel it/),
    })
    expect(await answer('paid_elsewhere')).toMatchObject({ code: 'SALARY_RUN_EARLIER_PAY_IN_PAYMENT', messageSv: expect.stringContaining('annars betalas lönen ut två gånger') })
  })
})
