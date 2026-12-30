import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import type { OperationContext } from '@/lib/operations/types'

const mock = vi.hoisted(() => ({ service: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.service }))

import { answerEarlierPay, correctedSalariesToSettle, readEarlierPay, type AskedEmployee } from '../earlier-pay'
import { loadCorrectionPaidBefore, payableAmount } from '../payable'

const COMPANY = 'company-1'
type Row = Record<string, unknown>

const run = (id: string, corrects_run_id: string | null, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, status: 'corrected', corrects_run_id, payment_date: '2026-10-25', payment_file_generated_at: null, salary_entry_id: null, ...overrides,
})
const pay = (runId: string, name: string, net: number): Row => ({
  // Read in another order than by name.
  id: `${runId}-${[...name].reverse().join('')}`, company_id: COMPANY, salary_run_id: runId, employee_id: `emp-${name}`, net_salary: net, tax_withheld: 9000, tax_withheld_override: null,
  employee: { first_name: name, last_name: 'Berg' },
})
const order = (id: string, name: string, status: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, purpose: 'salary', salary_run_id: 'run-0', employee_id: `emp-${name}`, status, amount: '30000.00', currency: 'SEK', cash_account_id: 'acct-1',
  requested_execution_date: '2026-10-23', cancelled_by: null, provider_payment_id: `op-${id}`, provider_status: status === 'cancelled' ? 'CANC' : null, provider_error_code: null,
  matched_transaction_id: null, outcome_unknown_at: null, signed_at: null,
  created_at: '2026-10-22T08:00:00Z', updated_at: '2026-10-22T22:30:00Z', ...overrides,
})
/** How much somebody said the employee of an ended payment has got, on run-1 unless it says otherwise. */
const said = (payment_order_id: string, amount: number, salary_run_id = 'run-1', occurred_at = '2026-10-26T08:00:00Z'): Row => ({
  id: `${payment_order_id}-${salary_run_id}-${occurred_at}`, company_id: COMPANY, payment_order_id, event_type: 'earlier_pay_answered', occurred_at, detail: { salary_run_id, amount },
  'detail->>salary_run_id': salary_run_id,
})
/** The same of an employee no payment ended for. */
const saidOf = (employee_id: string, amount: number, salary_run_id = 'run-1', occurred_at = '2026-10-26T08:00:00Z'): Row => ({
  ...said(null as never, amount, salary_run_id, occurred_at), id: `${employee_id}-${salary_run_id}-${occurred_at}`, detail: { salary_run_id, employee_id, amount },
})
/** What the page sends an answer about: the payments that ended, or the employee where none did. */
const askedAbout = ({ ended, employee_id, said: answer }: AskedEmployee) => (ended.length > 0 ? ended : [{ employee_id, answered_at: answer?.at ?? null }])
const debit = (id: string, overrides: Row = {}): Row => ({
  id, company_id: COMPANY, date: '2026-10-24', value_date: '2026-10-24', amount: -30000, currency: 'SEK', cash_account_id: 'acct-2', journal_entry_id: null, is_ignored: false, invoice_id: null, supplier_invoice_id: null, ...overrides,
})

/** run-1 corrects run-0, which paid Anna, Bertil and Cecilia through the bank; the payments say what became of it. */
const RUNS = [run('run-0', null), run('run-1', 'run-0', { status: 'approved' })]
const PAYS = ['Anna', 'Bertil', 'Cecilia'].flatMap((name) => [pay('run-0', name, 30000), pay('run-1', name, 31000)])
/** The bank has paid whoever `orders` says nothing of all that each corrected run was to bring them to: nothing is asked of them. */
const othersPaid = (orders: Row[], runs: Row[], pays: Row[]): Row[] => {
  const had = new Map<unknown, number>()
  return runs
    .filter((each) => runs.some((next) => next.corrects_run_id === each.id))
    .flatMap((each) => pays.filter((row) => row.salary_run_id === each.id && !orders.some((order) => order.employee_id === row.employee_id)))
    .flatMap(({ salary_run_id, employee_id, net_salary }) => {
      const amount = Number(net_salary) - (had.get(employee_id) ?? 0)
      if (amount <= 0) return []
      had.set(employee_id, Number(net_salary))
      return [order(`paid-${salary_run_id}-${employee_id}`, '', 'executed', { salary_run_id, employee_id, amount })]
    })
}
const books = (
  orders: Row[],
  { debits = [], events = [], runs = RUNS, pays = PAYS, others = 'paid' }: { debits?: Row[]; events?: Row[]; runs?: Row[]; pays?: Row[]; others?: 'paid' | 'without a payment' } = {},
) =>
  createRowsMockSupabase({
    salary_runs: runs,
    salary_run_employees: pays,
    payment_orders: others === 'paid' ? [...orders, ...othersPaid(orders, runs, pays)] : orders,
    payment_order_events: events,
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
  const askedOf = async (...args: Parameters<typeof books>) => (await readEarlierPay(ctxOf(books(...args)), 'run-1'))!.asked

  it('asks by name of each salary whose bank payment ended, with how and when, and names the payments the bank has not made yet', async () => {
    const db = books([
      order('o-b', 'Bertil', 'cancelled', { cancelled_by: 'user-1' }),
      order('o-a', 'Anna', 'rejected', { provider_error_code: 'FORMAT_ERROR' }),
      order('o-c', 'Cecilia', 'accepted'),
    ])
    // 22:30 UTC is the day after in Stockholm.
    const ended = { salary_run_id: 'run-0', amount: 30000, ended_on: '2026-10-23', left_account_on: null, unconfirmed: false, answered_at: null }
    const question = { net: 31000, by_bank: 0, likely: [0, 30000, 31000], salary: 30000, whole: 31000, said: null, own: null, paid_here: false, files: [], by_file: 0, left: null }
    expect(await readEarlierPay(ctxOf(db), 'run-1')).toEqual({
      asked: [
        { ...question, employee_id: 'emp-Anna', name: 'Anna Berg', ended: [{ ...ended, payment_order_id: 'o-a', employee_id: 'emp-Anna', name: 'Anna Berg', refused: true }] },
        { ...question, employee_id: 'emp-Bertil', name: 'Bertil Berg', ended: [{ ...ended, payment_order_id: 'o-b', employee_id: 'emp-Bertil', name: 'Bertil Berg', refused: false }] },
      ],
      open: [{ payment_order_id: 'o-c', salary_run_id: 'run-0', employee_id: 'emp-Cecilia', name: 'Cecilia Berg', amount: 30000, answer_lost: false }],
      file_made_at: null,
      pays_others: false,
      for_all: 'salary',
    })
  })

  it('tells of one cancelled here that the bank has not said that it is: it may have gone out', async () => {
    const unconfirmed = async (overrides: Row) => (await askedOf([order('o-a', 'Anna', 'cancelled', { cancelled_by: 'user-1', ...overrides })]))[0].ended[0].unconfirmed
    expect(await unconfirmed({ provider_status: 'RCVD' })).toBe(true)
    expect(await unconfirmed({ provider_status: 'CANC' })).toBe(false)
    expect(await unconfirmed({ provider_payment_id: null })).toBe(false)
  })

  const only = (...names: string[]) => PAYS.filter((row) => names.some((name) => row.employee_id === `emp-${name}`))

  it('tells the day the exact amount left the company, from another account too', async () => {
    const [anna] = await askedOf([order('o-a', 'Anna', 'rejected')], { debits: [debit('tx-1')], pays: only('Anna') })
    expect(anna.ended).toEqual([expect.objectContaining({ left_account_on: '2026-10-24' })])
  })

  it('says nothing of an amount that left when it may be a colleague\'s salary, or has come back', async () => {
    const leftOn = async (orders: Row[], debits: Row[], pays: Row[]) => (await askedOf(orders, { debits, pays })).map(({ ended }) => ended[0].left_account_on)
    const both = [order('o-a', 'Anna', 'rejected', { amount: 30000 }), order('o-b', 'Bertil', 'rejected', { amount: 30000 })]
    expect(await leftOn(both, [debit('tx-1')], only('Anna', 'Bertil'))).toEqual([null, null])
    expect(await leftOn(both, [debit('tx-1'), debit('tx-2')], only('Anna', 'Bertil'))).toEqual(['2026-10-24', '2026-10-24'])
    expect(await leftOn([both[0]], [debit('tx-1'), debit('tx-2', { amount: 30000 })], only('Anna'))).toEqual([null])
  })

  it('still asks when what the bank rows say cannot be read', async () => {
    const asked = [expect.objectContaining({ employee_id: 'emp-Anna', ended: [expect.objectContaining({ payment_order_id: 'o-a', left_account_on: null })] })]
    const unread = { data: null, error: { message: 'timeout' } }
    const db = books([order('o-a', 'Anna', 'rejected')])
    db.setTable('transactions', unread)
    expect((await readEarlierPay(ctxOf(db), 'run-1'))?.asked).toEqual(asked)
    // Nor the runs, read in a list for it: each run read by id is the correction and its chain.
    db.setTable('salary_runs', (calls) => {
      const id = calls.find(({ method, args }) => method === 'eq' && args[0] === 'id')?.args[1]
      return id ? { data: { id, corrects_run_id: id === 'run-1' ? 'run-0' : null, payment_file_generated_at: null } } : unread
    })
    expect((await readEarlierPay(ctxOf(db), 'run-1'))?.asked).toEqual(asked)
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('asks of each salary the bank has not paid all of: the run may have been paid by hand or by its file, or corrected before it was paid', async () => {
    const asks = async (runs: Row[], events: Row[] = []) =>
      (await readEarlierPay(ctxOf(books([order('o-a', 'Anna', 'executed')], { runs, events, others: 'without a payment' })), 'run-1'))!
    const question = { net: 31000, ended: [], by_bank: 0, likely: [0, 30000, 31000], salary: 30000, whole: 31000, said: null, own: null, paid_here: false, files: [], by_file: 0, left: null }
    expect(await asks(RUNS)).toEqual({
      asked: ['Bertil', 'Cecilia'].map((name) => ({ ...question, employee_id: `emp-${name}`, name: `${name} Berg` })),
      open: [],
      file_made_at: null,
      pays_others: false,
      for_all: 'salary',
    })
    // A payment file of the run is told: nobody knows whether the bank got it.
    expect((await asks([{ ...RUNS[0], payment_file_generated_at: '2026-10-22T08:00:00Z' }, RUNS[1]])).asked).toMatchObject([{ files: ['2026-10-22'] }, { files: ['2026-10-22'] }])
    // Said of them on this correction: it pays the rest, all of it, or nothing.
    const answers = [saidOf('emp-Bertil', 0), saidOf('emp-Cecilia', 0, 'run-1', '2026-10-26T07:00:00Z'), saidOf('emp-Cecilia', 30000)]
    expect((await asks(RUNS, answers)).asked).toMatchObject([{ said: { amount: 0 }, left: 31000 }, { said: { amount: 30000, at: '2026-10-26T08:00:00Z' }, left: 1000 }])
    expect((await asks(RUNS, [saidOf('emp-Bertil', 31000), saidOf('emp-Cecilia', 0, 'run-0')])).asked).toMatchObject([{ left: 0 }, { said: null, left: null }])
  })

  it('has nothing to ask of an ordinary run nor of one whose salaries were paid, and finds no run of another company', async () => {
    const db = books([order('o-a', 'Anna', 'executed')])
    const nothing = { asked: [], open: [], file_made_at: null, pays_others: false, for_all: null }
    expect(await readEarlierPay(ctxOf(db), 'run-0')).toEqual(nothing)
    expect(await readEarlierPay(ctxOf(db), 'run-1')).toEqual(nothing)
    expect(await readEarlierPay({ ...ctxOf(db), companyId: 'company-2' }, 'run-1')).toBeNull()
  })

  it('asks of somebody the correction has nothing to pay whatever the answer too: they may have got too much', async () => {
    const refused = [order('o-a', 'Anna', 'rejected')]
    const removed = [pay('run-0', 'Anna', 30000)]
    for (const pays of [removed, [...removed, pay('run-1', 'Anna', 0)]]) {
      expect(await askedOf(refused, { pays })).toMatchObject([{ net: 0, whole: 0, likely: [0, 30000], left: null }])
      expect(await askedOf(refused, { pays, events: [said('o-a', 30000)] })).toMatchObject([{ net: 0, left: -30000 }])
    }
    // The correction is paying them all of it already.
    const all = [...refused, order('o-1', 'Anna', 'approved', { salary_run_id: 'run-1', amount: '31000.00' })]
    expect(await askedOf(all)).toMatchObject([{ whole: 0, likely: [0, 30000], left: null }])
    expect(await askedOf(all, { events: [said('o-a', 30000)] })).toMatchObject([{ left: -30000 }])
  })

  it('leaves to pay what neither the answer nor the correction\'s own bank payment covers', async () => {
    const left = async (amount: number, ...here: Row[]) => {
      const [anna] = await askedOf([order('o-a', 'Anna', 'rejected'), ...here], { events: [said('o-a', amount)] })
      return [anna.left, anna.own]
    }
    const paidHere = (status: string, amount: string) => order('o-1', 'Anna', status, { salary_run_id: 'run-1', amount })

    expect(await left(0)).toEqual([31000, null])
    expect(await left(30000)).toEqual([1000, null])
    expect(await left(12345.67)).toEqual([18654.33, null])
    expect(await left(31000)).toEqual([0, null])
    expect(await left(31000.5)).toEqual([-0.5, null])
    for (const status of ['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted']) {
      expect(await left(0, paidHere(status, '1000.00'))).toEqual([30000, { amount: 1000, executed: false }])
    }
    expect(await left(30000, paidHere('executed', '1000.00'))).toEqual([0, { amount: 1000, executed: true }])
    expect(await left(30000, paidHere('executed', '31000.00'))).toEqual([-30000, { amount: 31000, executed: true }])
    // One that ended pays nothing, nor does a colleague's.
    expect(await left(30000, paidHere('rejected', '1000.00'), order('o-2', 'Bertil', 'executed', { salary_run_id: 'run-1' }))).toEqual([1000, null])
  })

  it('takes the correction\'s payment file to pay what was left when it was made, and an answer given since to count it', async () => {
    const withFile = async (amount: number, payment_file_generated_at: string, ...here: Row[]) => {
      const runs = [RUNS[0], { ...RUNS[1], payment_file_generated_at }]
      const known = await readEarlierPay(ctxOf(books([order('o-a', 'Anna', 'rejected'), ...here], { events: [said('o-a', amount)], runs })), 'run-1')
      expect(known!.file_made_at).toBe(payment_file_generated_at)
      return [known!.asked[0].by_file, known!.asked[0].left, known!.asked[0].files]
    }
    expect(await withFile(30000, '2026-10-26T23:00:00Z')).toEqual([1000, 0, []])
    expect(await withFile(32000, '2026-10-26T23:00:00Z')).toEqual([0, -1000, []])
    expect(await withFile(1000, '2026-10-25T08:00:00Z')).toEqual([0, 30000, ['2026-10-25']])
    // A bank payment made after the file, once somebody had said that it was not used, and refused too.
    const again = (created_at: string) => order('o-1', 'Anna', 'rejected', { salary_run_id: 'run-1', amount: '1000.00', created_at })
    expect(await withFile(30000, '2026-10-26T23:00:00Z', again('2026-10-27T08:00:00Z'))).toEqual([0, 1000, []])
    expect(await withFile(1000, '2026-10-25T08:00:00Z', again('2026-10-25T09:00:00Z'))).toEqual([0, 30000, []])
    expect(await withFile(30000, '2026-10-26T23:00:00Z', again('2026-10-26T09:00:00Z'))).toEqual([1000, 0, []])
    // One made to a colleague says nothing of hers.
    expect(await withFile(30000, '2026-10-26T23:00:00Z', { ...again('2026-10-27T08:00:00Z'), employee_id: 'emp-Bertil' })).toEqual([1000, 0, []])
  })

  it('tells the days of the payment files that may have paid them, the correction\'s own among them', async () => {
    const filed = (id: string, at: string) => ({ ...run(id, id === 'run-0' ? null : 'run-0'), payment_file_generated_at: at })
    const runs = [filed('run-0', '2026-10-24T23:00:00Z'), { ...filed('run-1', '2026-10-24T22:30:00Z'), status: 'approved' }]
    expect(await askedOf([order('o-a', 'Anna', 'rejected')], { runs })).toMatchObject([{ files: ['2026-10-25'], said: null, left: null }])
    expect(await askedOf([order('o-a', 'Anna', 'rejected')], { runs: [runs[0], { ...runs[1], payment_file_generated_at: '2026-10-28T08:00:00Z' }] })).toMatchObject([{ files: ['2026-10-25', '2026-10-28'] }])
  })

  describe('once the correction may have been paid, by its payment file or by hand', () => {
    const known = async (correction: Row, orders: Row[], events: Row[] = [], pays = PAYS) =>
      (await readEarlierPay(ctxOf(books(orders, { events, pays, runs: [RUNS[0], { ...RUNS[1], ...correction }] })), 'run-1'))!
    const lowered = (name: string) => PAYS.map((row) => (row.salary_run_id === 'run-1' && row.employee_id === `emp-${name}` ? { ...row, net_salary: 29000 } : row))
    const here = (name: string, status = 'executed') => order(`o-${name}`, name, status, { salary_run_id: 'run-1', amount: '1000.00' })
    const [anna, bertil] = [order('o-a', 'Anna', 'rejected'), order('o-b', 'Bertil', 'rejected')]
    const ways = [{ status: 'paid' }, { status: 'booked' }, { payment_file_generated_at: '2026-10-25T08:00:00Z' }]

    it('offers what it can have paid them too, unless it paid them through the bank', async () => {
      expect((await known({}, [anna])).asked).toMatchObject([{ paid_here: false, likely: [0, 30000, 31000] }])
      for (const way of ways) {
        expect((await known(way, [anna])).asked).toMatchObject([{ paid_here: true, likely: [0, 1000, 30000, 31000] }])
        expect((await known(way, [anna, here('Anna')])).asked).toMatchObject([{ paid_here: false, likely: [0, 30000], whole: 30000 }])
        // The first came by hand in part, and the correction lowers the salary: it paid them nothing.
        expect((await known(way, [{ ...anna, amount: '17500.00' }], [], lowered('Anna'))).asked).toMatchObject([{ paid_here: true, likely: [0, 12500, 29000, 30000] }])
      }
    })

    it('lets everybody be answered at once with the whole corrected salary, unless one of them may have got more', async () => {
      const forAll = async (way: Row, pays = PAYS, events: Row[] = []) => (await known(way, [anna, bertil], events, pays)).for_all
      expect(await forAll({})).toBe('salary')
      // Nothing of the correction is paid: the earlier salary is what they have got, whatever it is now.
      expect(await forAll({}, lowered('Anna'))).toBe('salary')
      for (const way of ways) {
        expect(await forAll(way)).toBe('whole')
        expect(await forAll(way, lowered('Anna'))).toBeNull()
        // One who has been answered for is not asked of again.
        expect(await forAll(way, lowered('Anna'), [said('o-a', 30000)])).toBe('whole')
        // One of them has a bank payment of the correction, the other may have been paid another way.
        expect((await known(way, [anna, bertil, here('Anna', 'accepted')])).for_all).toBe('whole')
      }
    })

    it('says when a new payment of it would pay a colleague again', async () => {
      const paysOthers = async (...args: Parameters<typeof known>) => (await known(...args)).pays_others
      const answers = [said('o-a', 1000), said('o-b', 1000)]
      expect(await paysOthers({}, [anna], answers)).toBe(false)
      for (const way of ways) {
        expect(await paysOthers(way, [anna], answers)).toBe(true)
        // The others have payments of their own, but for one the bank refused.
        expect(await paysOthers(way, [anna, here('Bertil'), here('Cecilia', 'accepted')], answers)).toBe(false)
        expect(await paysOthers(way, [anna, here('Bertil'), here('Cecilia', 'rejected')], answers)).toBe(true)
        // Bertil is to be paid as well, or has got all of it.
        expect(await paysOthers(way, [anna, bertil, here('Cecilia')], answers)).toBe(false)
        expect(await paysOthers(way, [anna, bertil, here('Cecilia')], [answers[0], said('o-b', 31000)])).toBe(false)
      }
    })
  })

  it('asks one question of an employee whose payments ended on several of the runs, until every one of them is answered here', async () => {
    const runs = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'approved' })]
    const orders = [order('o-0', 'Anna', 'rejected'), order('o-1', 'Anna', 'cancelled', { salary_run_id: 'run-1', amount: '1000.00' })]
    const asked = async (events: Row[]) =>
      (await readEarlierPay(ctxOf(books(orders, { runs, events, pays: [...PAYS, pay('run-2', 'Anna', 31500)] })), 'run-2'))!.asked.map(({ ended, likely, left }) => [
        ended.map((payment) => payment.payment_order_id), likely, left,
      ])
    const both = ['o-1', 'o-0']
    expect(await asked([])).toEqual([[both, [0, 30000, 31000, 31500], null]])
    // Said on the correction before this one, or of only one of the two.
    expect(await asked([said('o-0', 0), said('o-1', 0)])).toEqual([[both, expect.anything(), null]])
    expect(await asked([said('o-0', 0, 'run-2')])).toEqual([[both, expect.anything(), null]])
    expect(await asked([said('o-0', 30000, 'run-2'), said('o-1', 30000, 'run-2')])).toEqual([[both, expect.anything(), 1500]])
  })

  it('offers no answer below what the bank has paid, though the correction lowers the salary below it', async () => {
    const runs = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'approved' })]
    const orders = [order('o-0', 'Anna', 'executed'), order('o-1', 'Anna', 'rejected', { salary_run_id: 'run-1', amount: '1000.00' })]
    const { asked } = (await readEarlierPay(ctxOf(books(orders, { runs, pays: [...PAYS, pay('run-2', 'Anna', 29000)] })), 'run-2'))!
    expect(asked).toMatchObject([{ by_bank: 30000, whole: 30000, likely: [30000, 31000] }])
  })

  it('lets nobody be answered with their earlier salary where a correction before this one changed it, for it is two amounts', async () => {
    const runs = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'approved' })]
    const orders = [order('o-a', 'Anna', 'rejected'), order('o-b', 'Bertil', 'rejected')]
    const forAll = async (changed: number) => {
      const pays = ['Anna', 'Bertil'].flatMap((name) => [pay('run-0', name, 30000), pay('run-1', name, name === 'Anna' ? changed : 30000), pay('run-2', name, 29000)])
      const known = (await readEarlierPay(ctxOf(books(orders, { runs, pays })), 'run-2'))!
      return [known.for_all, known.asked.map(({ likely }) => likely)]
    }
    expect(await forAll(30000)).toEqual(['salary', [[0, 29000, 30000], [0, 29000, 30000]]])
    expect(await forAll(28000)).toEqual([null, [[0, 28000, 29000, 30000], [0, 29000, 30000]]])
  })
})

describe('people who answer what is true and do what the page says', () => {
  /** A company's books, drawn from the seed. */
  function booksOf(seed: number) {
    let state = seed
    const draw = () => {
      state = (state + 0x6d2b79f5) | 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
    }
    const pick = <T>(...of: T[]) => of[Math.floor(draw() * of.length)]
    let clock = Date.parse('2026-10-01T08:00:00Z')
    const now = () => new Date((clock += 60_000)).toISOString()
    const [runs, pays, orders, events]: Row[][] = [[], [], [], []]
    return { pick, now, runs, pays, orders, events, ctx: () => ctxOf(books(orders, { runs, pays, events, others: 'without a payment' })) }
  }

  /** What can become of a payment next. One that is submitted waits for its BankID: it is signed, or let go. */
  const NEXT: Record<string, string[]> = {
    draft: ['approved', 'approved', 'cancelled'],
    approved: ['submitted', 'submitted', 'accepted', 'cancelled'],
    submitted: ['accepted', 'approved'],
    accepted: ['executed', 'executed', 'rejected', 'cancelled'],
  }
  const ON_ITS_WAY = Object.keys(NEXT)

  it('get every salary right to the öre, and none twice, whatever became of the payments', async () => {
    /** What the people came to do, over all the companies. */
    const done = new Set<string>()
    for (let seed = 1; seed <= 200; seed++) {
      const { pick, now, runs, pays, orders, events, ctx } = booksOf(seed)
      const staff = ['Anna', 'Bertil', 'Cecilia'].slice(0, pick(1, 2, 3))
      const got = new Map(staff.map((name) => [name, 0]))
      const person = ({ name }: AskedEmployee) => name.split(' ')[0]
      const ofPerson = (name: string, ...statuses: string[]) => orders.filter((order) => order.employee_id === `emp-${name}` && statuses.includes(order.status as string))
      const sum = (of: Row[]) => of.reduce((total, { amount }) => total + Number(amount), 0)
      const has = (name: string) => roundOre(got.get(name)! + sum(ofPerson(name, ...ON_ITS_WAY)))
      const give = (name: string, amount: number) => got.set(name, roundOre(got.get(name)! + amount))
      const [corrections, largest] = [pick(1, 2, 3), new Map(staff.map((name) => [name, 0]))]

      for (let i = 0; i <= corrections; i++) {
        const thisRun = run(`run-${i}`, i > 0 ? `run-${i - 1}` : null, { status: 'approved' })
        const id = thisRun.id as string
        runs.push(thisRun)
        const nets = new Map(staff.map((name) => [name, pick(0, 28000.5, 30000, 30000, 31000, 31500)]))
        for (const [name, net] of nets) {
          pays.push(pay(id, name, net))
          largest.set(name, Math.max(largest.get(name)!, net))
        }
        const owed = (name: string) => roundOre(nets.get(name)! - has(name))
        const ownOf = (name: string) => ofPerson(name, ...ON_ITS_WAY, 'executed').find((order) => order.salary_run_id === id)
        /** What they have got, but for the correction's own bank payment. */
        const truth = (name: string) => roundOre(has(name) - Number(ownOf(name)?.amount ?? 0))
        /** The payment file nobody has given to the bank yet, and those paid on this run by one that was, or by hand. */
        let file: Array<[string, number]> | null = null
        const paidOutside = new Set<string>()
        const payables = async () => {
          const chain = await loadCorrectionPaidBefore(ctx().supabase, COMPANY, { id, corrects_run_id: thisRun.corrects_run_id as string | null })
          if (!chain.ok) throw chain.error
          return staff.flatMap((name): Array<[string, number]> => {
            const asked = chain.paidBefore?.byEmployee.get(`emp-${name}`)?.asked
            const row = { net_salary: nets.get(name)!, tax_withheld: 9000, tax_withheld_override: null }
            return asked && !asked.said ? [] : [[name, payableAmount(row, `emp-${name}`, chain.paidBefore)]]
          })
        }
        // As the database takes an answer (answer_earlier_salary_pay).
        type Answer = { payment_order_id?: string; employee_id?: string; answered_at: string | null; amount: number }
        const rpc = async (_: string, { p_file_made_at, p_answers }: { p_file_made_at: string | null; p_answers: Answer[] }) => {
          const about = (of: Answer, event: Row) => (of.payment_order_id ? event.payment_order_id === of.payment_order_id : !event.payment_order_id && (event.detail as Row).employee_id === of.employee_id)
          const lastAnswer = (of: Answer) => events.filter((event) => about(of, event) && (event.detail as Row).salary_run_id === id).at(-1)?.occurred_at ?? null
          if (p_file_made_at !== thisRun.payment_file_generated_at || p_answers.some((of) => of.answered_at !== lastAnswer(of))) return { data: { ok: false, code: 'changed' } }
          const people = p_answers.map((of) => of.employee_id ?? orders.find((order) => order.id === of.payment_order_id)!.employee_id)
          if (orders.some((order) => order.salary_run_id === id && order.status === 'submitted' && people.includes(order.employee_id))) return { data: { ok: false, code: 'in_signing' } }
          for (const { payment_order_id, employee_id, amount } of p_answers) {
            events.push({ ...(payment_order_id ? said(payment_order_id, amount, id, now()) : saidOf(employee_id!, amount, id, now())), id: `e-${events.length}` })
          }
          for (const [name, payable] of await payables()) {
            const own = ownOf(name)
            if (own && ['draft', 'approved'].includes(own.status as string) && Number(own.amount) !== payable) own.status = 'cancelled'
          }
          return { data: { ok: true } }
        }
        mock.service = { rpc }

        for (let step = 0; ; step++) {
          expect(step).toBeLessThan(300)
          const page = (await readEarlierPay(ctx(), id))!
          const answer = async (how: string, of: AskedEmployee[], amountOf: (employee: AskedEmployee) => number | null) => {
            const outcome = await answerEarlierPay(ctx(), { salaryRunId: id, fileMadeAt: page.file_made_at, answers: of.map((employee) => ({ payments: askedAbout(employee), amount: amountOf(employee)! })) })
            if (outcome.ok && !outcome.dryRun) {
              done.add(how)
              // What is kept is what is true.
              for (const employee of outcome.data.asked.filter(({ employee_id }) => of.some((each) => each.employee_id === employee_id))) {
                expect([seed, how, employee.name, employee.said?.amount]).toEqual([seed, how, employee.name, truth(person(employee))])
              }
              return
            }
            const inSigning = of.flatMap((employee) => ofPerson(person(employee), 'submitted').filter((order) => order.salary_run_id === id))
            expect([seed, how, outcome, inSigning.length > 0]).toEqual([seed, how, expect.objectContaining({ code: 'CONFLICT' }), true])
            done.add('is refused while a payment is in signing')
            for (const payment of inSigning) payment.status = pick(...NEXT.submitted)
          }
          const true_ = (employee: AskedEmployee) => truth(person(employee))
          // It is booked, and so can be corrected, whether anybody has been paid or not.
          if (i < corrections && pick(true, false, false)) break

          const unanswered = page.asked.filter((employee) => !employee.said)
          if (unanswered.length > 0) {
            // An answer for everybody is given when what it says is true of each of them.
            const says = {
              whole: (employee: AskedEmployee) => has(person(employee)) >= employee.net,
              salary: (employee: AskedEmployee) => pays.some((row) => row.employee_id === employee.employee_id && row.salary_run_id !== id && row.net_salary === true_(employee)),
            }
            const { for_all } = page
            if (for_all && unanswered.every(says[for_all])) await answer(`all: ${for_all}`, unanswered, (employee) => employee[for_all])
            else if (unanswered.every((employee) => employee.by_bank === 0 && true_(employee) === 0)) await answer('all: nothing', unanswered, () => 0)
            else await answer(unanswered[0].likely.includes(true_(unanswered[0])) ? 'chosen' : 'typed', [unanswered[0]], true_)
            continue
          }
          const inCash = page.asked.find((employee) => owed(person(employee)) >= 5000 && !(file ?? []).some(([name]) => name === person(employee)))
          if (inCash && pick(true, ...Array<boolean>(9).fill(false))) {
            give(person(inCash), 5000)
            continue
          }
          if (file && pick(true, false)) {
            const outdated = page.asked.some((employee) => employee.said!.at > page.file_made_at!)
            // Who has it in hand sees what it pays: one that pays somebody more than is left is thrown away.
            if ((file as Array<[string, number]>).every(([name, amount]) => amount <= owed(name))) {
              done.add(outdated ? 'approves the file made before an answer' : 'approves the file')
              for (const [name, amount] of file as Array<[string, number]>) {
                give(name, amount)
                paidOutside.add(name)
              }
            } else expect([seed, outdated]).toEqual([seed, true])
            file = null
            continue
          }
          const changed = page.asked.find((employee) => roundOre(employee.left! + (file ? employee.by_file : 0)) !== owed(person(employee)))
          if (changed) {
            await answer('changed', [changed], true_)
            continue
          }

          const byHand = (name: string) => {
            give(name, owed(name))
            paidOutside.add(name)
            if (file?.some(([paid]) => paid === name)) file = null
            if (!page.asked.some((employee) => person(employee) === name)) thisRun.status = 'booked'
          }
          const waits = page.asked.find((employee) => employee.left! > 0)
          const unpaid = waits ? person(waits) : staff.find((name) => owed(name) > 0 && !(file ?? []).some(([paid]) => paid === name))
          if (!unpaid) {
            const open = staff.flatMap((name) => ofPerson(name, ...ON_ITS_WAY))
            if (open.length > 0 && (i === corrections || pick(true, false))) {
              for (const payment of pick(open, [pick(...open)])) {
                const name = (payment.employee_id as string).slice(4)
                payment.status = pick(...NEXT[payment.status as string])
                if (payment.status === 'executed') give(name, Number(payment.amount))
                // Somebody may pay it by hand before anybody is asked.
                if (['rejected', 'cancelled'].includes(payment.status as string) && owed(name) > 0 && pick(true, false)) byHand(name)
              }
              continue
            }
            if (file) continue
            break
          }

          const toPay = (await payables()).filter(([name, amount]) => amount > 0 && !ownOf(name))
          // One the page asks about has been answered for, but for what the payment file has paid them since.
          const othersHaveGot = toPay.some(([name]) => paidOutside.has(name) && page.asked.find((employee) => person(employee) === name)?.by_file !== 0)
          // The page says when they can be paid by hand only; for a payment of this run that ended, the dialog asks whether anybody has been paid another way.
          if (waits ? waits.own || (page.pays_others && othersHaveGot) : othersHaveGot) {
            done.add('by hand alone')
            byHand(unpaid)
            continue
          }
          expect([seed, toPay]).toEqual([seed, toPay.map(([name]) => [name, owed(name)])])
          expect(toPay.map(([name]) => name)).toContain(unpaid)
          const way = pick('bank', 'bank', 'file', 'hand')
          if (way === 'bank') {
            for (const [name, amount] of toPay) orders.push(order(`o-${orders.length}`, name, pick('draft', 'approved', 'submitted', 'accepted'), { salary_run_id: id, amount, created_at: now() }))
            file = null
          } else if (way === 'hand') {
            for (const [name] of toPay) byHand(name)
            thisRun.status = pick('paid', 'booked')
          } else if (!staff.some(ownOf)) {
            thisRun.payment_file_generated_at = now()
            file = toPay
          }
          for (const name of staff) expect(has(name)).toBeLessThanOrEqual(largest.get(name)!)
        }
        if (i === corrections) {
          for (const name of staff) expect([seed, name, got.get(name)! >= nets.get(name)!, got.get(name)! <= largest.get(name)!]).toEqual([seed, name, true, true])
          const { salaries } = await correctedSalariesToSettle(ctx().supabase, COMPANY, runs.slice(0, -1).map((each) => each.id as string))
          expect([seed, salaries]).toEqual([seed, []])
        }
        thisRun.status = 'corrected'
        for (const payment of orders) if (['draft', 'approved', 'submitted'].includes(payment.status as string) && pick(true, false)) payment.status = 'accepted'
      }
    }
    expect([...done].sort()).toEqual([
      'all: nothing',
      'all: salary',
      'all: whole',
      'approves the file',
      'approves the file made before an answer',
      'by hand alone',
      'changed',
      'chosen',
      'is refused while a payment is in signing',
      'typed',
    ])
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

  const answerOf = (amount: number, ...payment_order_ids: string[]) => ({ payments: payment_order_ids.map((payment_order_id) => ({ payment_order_id, answered_at: null as string | null })), amount })

  it('writes each answer on every payment it is about, through the database function and as the person, and gives back what is known then', async () => {
    const events: Row[] = []
    const wrote = answered({ ok: true }, () => events.push(said('o-a', 0), said('o-b', 30000)))
    const db = books([order('o-a', 'Anna', 'rejected'), order('o-b', 'Bertil', 'rejected'), order('o-c', 'Cecilia', 'rejected')], { events })
    // Bertil's payment as it is read names him too: the answer is still written on the payment alone.
    const [, bertil] = (await readEarlierPay(ctxOf(db), 'run-1'))!.asked
    expect(await answerEarlierPay(ctxOf(db), { salaryRunId: 'run-1', fileMadeAt: null, answers: [answerOf(0, 'o-a'), { payments: bertil.ended, amount: 30000 }] })).toMatchObject({
      ok: true,
      data: { asked: [{ name: 'Anna Berg', left: 31000 }, { name: 'Bertil Berg', left: 1000 }, { name: 'Cecilia Berg', left: null }] },
    })
    expect(wrote()).toEqual({
      p_company_id: COMPANY,
      p_salary_run_id: 'run-1',
      p_file_made_at: null,
      p_answers: [{ payment_order_id: 'o-a', answered_at: null, amount: 0 }, { payment_order_id: 'o-b', answered_at: null, amount: 30000 }],
      p_user_id: 'user-1',
    })
  })

  it('writes the answer about an employee no payment ended for on the employee, and takes none that is behind', async () => {
    const wrote = answered({ ok: true })
    const about = (employee_id: string, amount: number, answered_at: string | null = null) => ({ payments: [{ employee_id, answered_at }], amount })
    const answer = (orders: Row[], ...answers: Array<ReturnType<typeof about>>) =>
      answerEarlierPay(ctxOf(books(orders, { others: 'without a payment' })), { salaryRunId: 'run-1', fileMadeAt: null, answers })
    // A payment to Anna has ended, and Cecilia's is still on its way.
    const orders = [order('o-a', 'Anna', 'rejected'), order('o-c', 'Cecilia', 'accepted')]
    for (const employee_id of ['emp-Anna', 'emp-Cecilia', 'emp-David']) expect(await answer(orders, about(employee_id, 0))).toMatchObject({ ok: false, code: 'CONFLICT' })
    // The bank has paid Bertil part of it.
    expect(await answer([order('o-b', 'Bertil', 'executed', { amount: '1000.00' })], about('emp-Bertil', 999.99))).toEqual({ ok: false, code: 'VALIDATION_ERROR' })
    expect(wrote()).toBeUndefined()

    const saw = '2026-10-26T08:00:00.123456+00:00'
    expect(await answer(orders, about('emp-Bertil', 30000, saw))).toMatchObject({ ok: true })
    expect(wrote()).toMatchObject({ p_answers: [{ employee_id: 'emp-Bertil', answered_at: saw, amount: 30000 }] })
  })

  it('takes an answer only about exactly the payments that are asked about, so nobody answers on a page that is behind', async () => {
    const wrote = answered({ ok: true })
    const runs = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'approved' })]
    const orders = [
      order('o-0', 'Anna', 'rejected'),
      order('o-1', 'Anna', 'rejected', { salary_run_id: 'run-1' }),
      order('o-b', 'Bertil', 'accepted'),
      order('o-c', 'Cecilia', 'rejected'),
      order('o-x', 'Anna', 'rejected', { salary_run_id: 'run-9' }),
    ]
    const db = books(orders, { runs, pays: [...PAYS, pay('run-2', 'Anna', 31500), pay('run-2', 'Cecilia', 31500)] })
    const answer = (ctx: OperationContext, ...ids: string[]) => answerEarlierPay(ctx, { salaryRunId: 'run-2', fileMadeAt: null, answers: [answerOf(0, ...ids)] })
    for (const ids of [['o-0'], ['o-1'], ['o-b'], ['o-x'], ['o-0', 'o-1', 'o-c']]) {
      expect(await answer(ctxOf(db), ...ids)).toMatchObject({ ok: false, code: 'CONFLICT', messageSv: expect.stringMatching(/har ändrats sedan sidan lästes/) })
    }
    expect(await answer({ ...ctxOf(db), companyId: 'company-2' }, 'o-0', 'o-1')).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    expect(wrote()).toBeUndefined()
    expect(await answer(ctxOf(db), 'o-0', 'o-1')).toMatchObject({ ok: true })
    expect(wrote()).toMatchObject({ p_answers: [{ payment_order_id: 'o-0', amount: 0 }, { payment_order_id: 'o-1', amount: 0 }] })
  })

  it('hands on what the person saw, not what is known now: whether it still holds is settled where the answer is written', async () => {
    const wrote = answered({ ok: false, code: 'changed' })
    const [saw, since] = ['2026-10-26T08:00:00.123456+00:00', '2026-10-27T08:00:00.123456+00:00']
    const db = books([order('o-a', 'Anna', 'rejected')], { events: [said('o-a', 31000, 'run-1', since)], runs: [RUNS[0], { ...RUNS[1], payment_file_generated_at: since }] })
    const answers = [{ payments: [{ payment_order_id: 'o-a', answered_at: saw }], amount: 0 }]
    expect(await answerEarlierPay(ctxOf(db), { salaryRunId: 'run-1', fileMadeAt: saw, answers })).toMatchObject({ ok: false, code: 'CONFLICT', messageSv: expect.stringMatching(/har ändrats sedan sidan lästes/) })
    expect(wrote()).toMatchObject({ p_file_made_at: saw, p_answers: [{ payment_order_id: 'o-a', answered_at: saw, amount: 0 }] })
  })

  it('takes no amount below what the bank has paid, or still may', async () => {
    const wrote = answered({ ok: true })
    const runs = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'approved' })]
    const orders = [order('o-0', 'Anna', 'rejected'), order('o-1', 'Anna', 'accepted', { salary_run_id: 'run-1', amount: '1000.00' })]
    const db = books(orders, { runs, pays: [...PAYS, pay('run-2', 'Anna', 31500)] })
    const answer = (amount: number) => answerEarlierPay(ctxOf(db), { salaryRunId: 'run-2', fileMadeAt: null, answers: [answerOf(amount, 'o-0')] })
    expect(await answer(999.99)).toEqual({ ok: false, code: 'VALIDATION_ERROR' })
    expect(wrote()).toBeUndefined()
    // What a computer makes of an amount in decimals is written as the amount.
    expect(await answer(1000.000000001)).toMatchObject({ ok: true })
    expect(wrote()).toMatchObject({ p_answers: [{ payment_order_id: 'o-0', amount: 1000 }] })
  })

  it('says why no answer is taken: a payment waits for its signature, or the correction is itself corrected', async () => {
    const refusedWith = async (code: string) => {
      answered({ ok: false, code })
      return answerEarlierPay(ctxOf(books([order('o-a', 'Anna', 'rejected')])), { salaryRunId: 'run-1', fileMadeAt: null, answers: [answerOf(0, 'o-a')] })
    }
    expect(await refusedWith('in_signing')).toMatchObject({ ok: false, code: 'CONFLICT', messageSv: expect.stringMatching(/väntar på signering/), messageEn: expect.stringMatching(/waiting to be signed/) })
    expect(await refusedWith('run_corrected')).toEqual({ ok: false, code: 'SALARY_RUN_ALREADY_CORRECTED' })
    expect(await refusedWith('invalid_payload')).toEqual({ ok: false, code: 'UNKNOWN_ERROR', details: { rpc_code: 'invalid_payload' } })
  })
})

describe('correctedSalariesToSettle', () => {
  /** run-0 corrected by run-1, and that by run-2: the last one asks. */
  const CHAIN = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'draft', payment_date: '2026-11-25' })]
  const pays = [...PAYS, ...['Anna', 'Bertil', 'Cecilia'].map((name) => pay('run-2', name, 31500))]
  const settle = async (
    orders: Row[],
    { runs = CHAIN, events = [], of = ['run-0', 'run-1'], others }: { runs?: Row[]; events?: Row[]; of?: string[]; others?: 'without a payment' } = {},
  ) => {
    const db = books(orders, { runs, pays, events, others })
    const { salaries, of: told, asked } = await correctedSalariesToSettle(db.supabase as unknown as SupabaseClient, COMPANY, of)
    return { salaries, told: [...told], asked: [...asked] }
  }
  const salary = { salary_run_id: 'run-2', currency: 'SEK', answered: false, due_date: '2026-11-25' }

  it('asks once on the last correction, whichever run the salary was on, with the most that can be left', async () => {
    const orders = [
      order('o-a', 'Anna', 'rejected'),
      order('o-b0', 'Bertil', 'executed'),
      order('o-b', 'Bertil', 'rejected', { salary_run_id: 'run-1', amount: '1000.00' }),
    ]
    expect(await settle(orders)).toEqual({
      salaries: [
        { ...salary, employee_id: 'emp-Anna', payee_name: 'Anna Berg', amount: 31500 },
        { ...salary, employee_id: 'emp-Bertil', payee_name: 'Bertil Berg', amount: 1500 },
      ],
      told: ['run-0', 'run-1'],
      asked: ['run-2:emp-Anna', 'run-2:emp-Bertil'],
    })
  })

  it('leaves out one no payment ended for: that the correction asks of them is no failed payment', async () => {
    const orders = [order('o-a', 'Anna', 'rejected')]
    for (const events of [[], [saidOf('emp-Bertil', 0, 'run-2')]]) expect(await settle(orders, { events, others: 'without a payment' })).toEqual(await settle(orders))
    expect((await settle(orders)).asked).toEqual(['run-2:emp-Anna'])
    // Said to have got all of it: a payment of the correction to them that ended leaves nothing to pay.
    expect(await settle(orders, { events: [saidOf('emp-Bertil', 31500, 'run-2')], others: 'without a payment' })).toEqual({
      ...(await settle(orders)),
      asked: ['run-2:emp-Anna', 'run-2:emp-Bertil'],
    })
  })

  it('leaves out one with nothing left to pay, and keeps one with something left until it is paid', async () => {
    const orders = [order('o-a', 'Anna', 'rejected'), order('o-b', 'Bertil', 'rejected'), order('o-c', 'Cecilia', 'rejected')]
    const events = [said('o-a', 31500, 'run-2'), said('o-b', 30000, 'run-2'), said('o-c', 40000, 'run-2')]
    const bertil = { ...salary, employee_id: 'emp-Bertil', payee_name: 'Bertil Berg', answered: true }
    // Those settled are asked about all the same: a payment of the correction to them that ended leaves nothing to pay.
    expect(await settle(orders, { events })).toMatchObject({ salaries: [{ ...bertil, amount: 1500 }], asked: ['run-2:emp-Anna', 'run-2:emp-Bertil', 'run-2:emp-Cecilia'] })
    const paying = (status: string, amount = '1500.00') => order('o-2', 'Bertil', status, { salary_run_id: 'run-2', amount })
    // A draft counts too: it has a row of its own until it is signed.
    for (const status of ['draft', 'approved', 'executed']) expect((await settle([...orders, paying(status)], { events })).salaries).toEqual([])
    // Part of it is being paid and nobody has said the rest: the most that can be left is less by it.
    expect((await settle([orders[1], paying('approved')])).salaries).toEqual([{ ...bertil, answered: false, amount: 30000 }])
    expect(await settle([orders[1], paying('approved', '31500.00')])).toMatchObject({ salaries: [], asked: ['run-2:emp-Bertil'] })
    // Said of the correction before, which has been corrected since: asked again.
    expect((await settle([orders[1]], { events: [said('o-b', 0)] })).salaries).toEqual([{ ...bertil, answered: false, amount: 31500 }])
  })

  it('has nothing to say of a run whose correction has been deleted, and reads no other company\'s runs', async () => {
    const orders = [order('o-a', 'Anna', 'rejected')]
    const nothing = { salaries: [], told: [], asked: [] }
    expect(await settle(orders, { runs: [CHAIN[0]], of: ['run-0'] })).toEqual(nothing)
    expect(await settle(orders, { runs: [CHAIN[0], run('run-1', 'run-0', { company_id: 'company-2', status: 'draft' })], of: ['run-0'] })).toEqual(nothing)
    // The last correction is corrected too, by one that was deleted.
    expect(await settle(orders, { runs: CHAIN.slice(0, 2) })).toEqual(nothing)
  })
})
