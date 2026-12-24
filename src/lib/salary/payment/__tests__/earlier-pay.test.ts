import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext } from '@/lib/operations/types'

const mock = vi.hoisted(() => ({ service: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.service }))

import { answerEarlierPay, earlierPaysToSettle, readEarlierPay } from '../earlier-pay'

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
/** What somebody said of a payment, on run-1 unless it says otherwise. */
const said = (payment_order_id: string, event_type: string, salary_run_id = 'run-1', occurred_at = '2026-10-26T08:00:00Z'): Row => ({
  id: `${payment_order_id}-${event_type}-${salary_run_id}`, company_id: COMPANY, payment_order_id, event_type, occurred_at, detail: { salary_run_id },
})
const debit = (id: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, date: '2026-10-24', value_date: '2026-10-24', amount: -30000, currency: 'SEK', cash_account_id: 'acct-2', journal_entry_id: null, is_ignored: false, invoice_id: null, supplier_invoice_id: null, ...overrides,
})

/** run-1 corrects run-0, which paid Anna, Bertil and Cecilia through the bank; the payments say what became of it. */
const RUNS = [run('run-0', null), run('run-1', 'run-0', { status: 'approved' })]
const PAYS = ['Anna', 'Bertil', 'Cecilia'].flatMap((name) => [pay('run-0', name, 30000), pay('run-1', name, 31000)])
const books = (orders: Row[], { debits = [], events = [], runs = RUNS, pays = PAYS }: { debits?: Row[]; events?: Row[]; runs?: Row[]; pays?: Row[] } = {}) =>
  createRowsMockSupabase({
    salary_runs: runs,
    salary_run_employees: pays,
    payment_orders: orders,
    payment_order_events: events,
    salary_payment_files: [],
    transactions: debits,
    open_bank_rows: debits,
  })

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
    const known = { salary_run_id: 'run-0', amount: 30000 }
    // 22:30 UTC is the day after in Stockholm.
    const ended = { ...known, ended_on: '2026-10-23', left_account_on: null, corrected_since: false, answer: null }
    expect(await readEarlierPay(ctxOf(db), 'run-1')).toEqual({
      ended: [
        { ...ended, payment_order_id: 'o-a', employee_id: 'emp-Anna', name: 'Anna Berg', refused: true },
        { ...ended, payment_order_id: 'o-b', employee_id: 'emp-Bertil', name: 'Bertil Berg', refused: false },
      ],
      open: [{ ...known, payment_order_id: 'o-c', employee_id: 'emp-Cecilia', name: 'Cecilia Berg', answer_lost: false }],
      to_pay: [],
    })
  })

  it('tells the day the exact amount left the company, from another account too, and gives the answer that was given', async () => {
    const known = await readEarlierPay(ctxOf(books([order('o-a', 'Anna', 'rejected')], { debits: [debit('tx-1')], events: [said('o-a', 'paid_elsewhere')] })), 'run-1')
    expect(known?.ended).toEqual([expect.objectContaining({ left_account_on: '2026-10-24', answer: 'paid_elsewhere' })])
  })

  it('says nothing of an amount that left when it may be a colleague\'s salary, or has come back', async () => {
    const leftOn = async (orders: Row[], debits: Row[]) => (await readEarlierPay(ctxOf(books(orders, { debits })), 'run-1'))?.ended.map((pay) => pay.left_account_on)
    const both = [order('o-a', 'Anna', 'rejected', { amount: 30000 }), order('o-b', 'Bertil', 'rejected', { amount: 30000 })]
    expect(await leftOn(both, [debit('tx-1')])).toEqual([null, null])
    expect(await leftOn(both, [debit('tx-1'), debit('tx-2')])).toEqual(['2026-10-24', '2026-10-24'])
    expect(await leftOn([both[0]], [debit('tx-1'), debit('tx-2', { amount: 30000 })])).toEqual([null])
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
    const nothing = { ended: [], open: [], to_pay: [] }
    expect(await readEarlierPay(ctxOf(db), 'run-0')).toEqual(nothing)
    expect(await readEarlierPay(ctxOf(db), 'run-1')).toEqual(nothing)
    expect(await readEarlierPay({ ...ctxOf(db), companyId: 'company-2' }, 'run-1')).toBeNull()
  })

  it('says when another correction lies between, which may have paid the salary by hand', async () => {
    const runs = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'approved' })]
    const orders = [order('o-b', 'Bertil', 'rejected'), order('o-2', 'Anna', 'rejected'), order('o-1', 'Anna', 'cancelled', { salary_run_id: 'run-1' })]
    const known = await readEarlierPay(ctxOf(books(orders, { runs, pays: [...PAYS, pay('run-2', 'Anna', 31500), pay('run-2', 'Bertil', 31500)] })), 'run-2')
    expect(known?.ended.map((pay) => [pay.name, pay.salary_run_id, pay.corrected_since])).toEqual([
      ['Anna Berg', 'run-0', true],
      ['Anna Berg', 'run-1', false],
      ['Bertil Berg', 'run-0', true],
    ])
  })

  it('names who is still to be paid the earlier salary, once somebody has said that it is not paid', async () => {
    const refused = order('o-a', 'Anna', 'rejected')
    const toPay = async ({ here = [], events = [said('o-a', 'not_paid')], ...rest }: { here?: Row[] } & Parameters<typeof books>[1] = {}) =>
      (await readEarlierPay(ctxOf(books([refused, ...here], { events, ...rest })), 'run-1'))?.to_pay
    const paidHere = (status: string, overrides: Row = {}) => [order('o-1', 'Anna', status, { salary_run_id: 'run-1', amount: '31000.00', ...overrides })]

    expect(await toPay()).toEqual(['emp-Anna'])
    expect(await toPay({ events: [] })).toEqual([])
    expect(await toPay({ events: [said('o-a', 'paid_elsewhere')] })).toEqual([])
    for (const status of ['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed']) {
      expect(await toPay({ here: paidHere(status) })).toEqual([])
    }
    // Refused here too: told as a payment of this run, which pays it again.
    expect(await toPay({ here: paidHere('rejected') })).toEqual([])
    // Taken away before anybody signed it, and a colleague's payment: the salary is still to pay.
    expect(await toPay({ here: paidHere('cancelled', { cancelled_by: 'user-1', provider_payment_id: null }) })).toEqual(['emp-Anna'])
    expect(await toPay({ here: [order('o-1', 'Bertil', 'executed', { salary_run_id: 'run-1' })] })).toEqual(['emp-Anna'])
    // A payment file of the correction pays it; a correction that leaves nothing to pay does not have to.
    expect(await toPay({ runs: [RUNS[0], { ...RUNS[1], payment_file_generated_at: '2026-10-27T08:00:00Z' }] })).toEqual([])
    expect(await toPay({ pays: [pay('run-0', 'Anna', 30000), pay('run-1', 'Anna', 0)] })).toEqual([])
  })
})

describe('answerEarlierPay', () => {
  /** The database function: its answer, and what it writes. */
  const answered = (result: unknown, written: () => void = () => {}) => {
    const service = createTableMockSupabase({
      'rpc:answer_earlier_salary_pay': () => {
        written()
        return { data: result }
      },
    })
    mock.service = service.supabase
    return () => service.findCall('rpc:answer_earlier_salary_pay', 'rpc')?.[0]
  }

  it('writes the answer through the database function, as the person, and gives back what is known then', async () => {
    const events: Row[] = []
    const wrote = answered({ ok: true }, () => events.push(said('o-a', 'not_paid')))
    const db = books([order('o-a', 'Anna', 'rejected'), order('o-b', 'Bertil', 'rejected')], { events })
    const outcome = await answerEarlierPay(ctxOf(db), { salaryRunId: 'run-1', paymentOrderIds: ['o-a'], answer: 'not_paid' })
    expect(outcome).toMatchObject({
      ok: true,
      data: { ended: [{ payment_order_id: 'o-a', answer: 'not_paid' }, { payment_order_id: 'o-b', answer: null }], to_pay: ['emp-Anna'] },
    })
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

  it('says who the correction has paid on the other answer, with what, and what to do about it', async () => {
    const db = books([order('o-a', 'Anna', 'rejected')])
    const refusedFor = async (answer: 'not_paid' | 'paid_elsewhere', ...paidBy: Array<[name: string, paid_by: string]>) => {
      answered({ ok: false, code: 'in_payment', details: { employees: paidBy.map(([name, paid_by]) => ({ employee_id: `emp-${name}`, name, paid_by })) } })
      return answerEarlierPay(ctxOf(db), { salaryRunId: 'run-1', paymentOrderIds: ['o-a'], answer })
    }
    const told = (messageSv: RegExp, messageEn: RegExp) => ({
      ok: false, code: 'SALARY_RUN_EARLIER_PAY_IN_PAYMENT', messageSv: expect.stringMatching(messageSv), messageEn: expect.stringMatching(messageEn),
    })
    expect(await refusedFor('not_paid', ['Anna', 'payment'])).toMatchObject(told(/betalning till Anna på bara skillnaden\. Avbryt den/, /payment to Anna of only the difference\. Cancel it/))
    expect(await refusedFor('not_paid', ['Anna', 'executed'])).toMatchObject(told(/^Rättelsen har redan betalat skillnaden till Anna\. Betala den tidigare lönen i internetbanken/, /already paid the difference to Anna\. Pay the earlier salary/))
    expect(await refusedFor('not_paid', ['Anna', 'file'])).toMatchObject(told(/betalfil som räknar den tidigare lönen till Anna som betald\. Betala den i internetbanken/, /payment file that counts the earlier salary to Anna as paid\. Pay it/))
    expect(await refusedFor('paid_elsewhere', ['Anna', 'payment'])).toMatchObject(told(/annars betalas lönen ut två gånger/, /or the salary is paid twice/))
    expect(await refusedFor('paid_elsewhere', ['Anna', 'executed'])).toMatchObject(told(/redan betalat hela lönen till Anna\..* för mycket betalats ut/, /already paid the whole salary to Anna\..* too much has been paid out/))
    // Each way it was paid has its own sentence.
    expect(await refusedFor('not_paid', ['Anna', 'executed'], ['Bertil', 'payment'], ['Cecilia', 'executed'])).toMatchObject(
      told(/betalning till Bertil på bara skillnaden\. .* Rättelsen har redan betalat skillnaden till Anna, Cecilia\./, /payment to Bertil of .* difference to Anna, Cecilia\./),
    )
  })

  it('takes no answer on a correction that is itself corrected', async () => {
    answered({ ok: false, code: 'run_corrected' })
    const db = books([order('o-a', 'Anna', 'rejected')])
    expect(await answerEarlierPay(ctxOf(db), { salaryRunId: 'run-1', paymentOrderIds: ['o-a'], answer: 'not_paid' })).toEqual({ ok: false, code: 'SALARY_RUN_ALREADY_CORRECTED' })
  })
})

describe('earlierPaysToSettle', () => {
  /** run-0 corrected by run-1, and that by run-2: the last one asks. */
  const CHAIN = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'draft' })]
  const pays = [...PAYS, ...['Anna', 'Bertil', 'Cecilia'].map((name) => pay('run-2', name, 31500))]
  const settle = async (orders: Row[], { runs = CHAIN, events = [] }: { runs?: Row[]; events?: Row[] } = {}) => {
    const db = books(orders, { runs, pays, events })
    const asked = orders.filter((row) => row.salary_run_id !== 'run-2') as Array<{ salary_run_id: string; employee_id: string }>
    return Object.fromEntries(await earlierPaysToSettle(db.supabase as unknown as SupabaseClient, COMPANY, asked))
  }

  it('asks on the last correction, whichever run the salary was on', async () => {
    const orders = [order('o-a', 'Anna', 'rejected'), order('o-b', 'Bertil', 'rejected', { salary_run_id: 'run-1' })]
    expect(await settle(orders)).toEqual({
      'run-0:emp-Anna': { run_id: 'run-2', to_pay: false },
      'run-1:emp-Bertil': { run_id: 'run-2', to_pay: false },
    })
  })

  it('leaves out one that is paid, and keeps one that is not until the correction has a payment to them', async () => {
    const orders = [order('o-a', 'Anna', 'rejected'), order('o-b', 'Bertil', 'rejected')]
    const events = [said('o-a', 'paid_elsewhere', 'run-1'), said('o-b', 'not_paid', 'run-2')]
    expect(await settle(orders, { events })).toEqual({ 'run-0:emp-Bertil': { run_id: 'run-2', to_pay: true } })
    expect(await settle([...orders, order('o-2', 'Bertil', 'approved', { salary_run_id: 'run-2', amount: '31500.00' })], { events })).toEqual({})
    // Said of the correction before, which has been corrected since: asked again.
    expect(await settle([orders[1]], { events: [said('o-b', 'not_paid', 'run-1')] })).toEqual({ 'run-0:emp-Bertil': { run_id: 'run-2', to_pay: false } })
  })

  it('has nothing left to settle of a salary a later correction paid whole through the bank', async () => {
    const whole = order('o-1', 'Anna', 'executed', { salary_run_id: 'run-1', amount: '31000.00' })
    expect(await settle([order('o-a', 'Anna', 'rejected'), whole])).toEqual({})
  })

  it('opens the corrected run itself when its correction has been deleted, and reads no other company\'s runs', async () => {
    const orders = [order('o-a', 'Anna', 'rejected')]
    const alone = { 'run-0:emp-Anna': { run_id: 'run-0', to_pay: false } }
    expect(await settle(orders, { runs: [CHAIN[0]] })).toEqual(alone)
    expect(await settle(orders, { runs: [CHAIN[0], run('run-1', 'run-0', { company_id: 'company-2' })] })).toEqual(alone)
  })
})
