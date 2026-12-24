import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext } from '@/lib/operations/types'

const mock = vi.hoisted(() => ({ service: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.service }))

import { answerEarlierPay, correctedSalariesToSettle, readEarlierPay } from '../earlier-pay'
import { loadCorrectionPaidBefore, payableAmount } from '../payable'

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
/** How much somebody said the employee of an ended payment has got, on run-1 unless it says otherwise. */
const said = (payment_order_id: string, amount: number, salary_run_id = 'run-1', occurred_at = '2026-10-26T08:00:00Z'): Row => ({
  id: `${payment_order_id}-${salary_run_id}-${occurred_at}`, company_id: COMPANY, payment_order_id, event_type: 'earlier_pay_answered', occurred_at, detail: { salary_run_id, amount },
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
    const ended = { salary_run_id: 'run-0', amount: 30000, ended_on: '2026-10-23', left_account_on: null }
    const question = { net: 31000, by_bank: 0, likely: [0, 30000], said: null, own: null, by_file: 0, left: null }
    expect(await readEarlierPay(ctxOf(db), 'run-1')).toEqual({
      asked: [
        { ...question, employee_id: 'emp-Anna', name: 'Anna Berg', ended: [{ ...ended, payment_order_id: 'o-a', employee_id: 'emp-Anna', name: 'Anna Berg', refused: true }] },
        { ...question, employee_id: 'emp-Bertil', name: 'Bertil Berg', ended: [{ ...ended, payment_order_id: 'o-b', employee_id: 'emp-Bertil', name: 'Bertil Berg', refused: false }] },
      ],
      open: [{ payment_order_id: 'o-c', salary_run_id: 'run-0', employee_id: 'emp-Cecilia', name: 'Cecilia Berg', amount: 30000, answer_lost: false }],
      file_made_on: null,
    })
  })

  it('tells the day the exact amount left the company, from another account too', async () => {
    const [anna] = await askedOf([order('o-a', 'Anna', 'rejected')], { debits: [debit('tx-1')] })
    expect(anna.ended).toEqual([expect.objectContaining({ left_account_on: '2026-10-24' })])
  })

  it('says nothing of an amount that left when it may be a colleague\'s salary, or has come back', async () => {
    const leftOn = async (orders: Row[], debits: Row[]) => (await askedOf(orders, { debits })).map(({ ended }) => ended[0].left_account_on)
    const both = [order('o-a', 'Anna', 'rejected', { amount: 30000 }), order('o-b', 'Bertil', 'rejected', { amount: 30000 })]
    expect(await leftOn(both, [debit('tx-1')])).toEqual([null, null])
    expect(await leftOn(both, [debit('tx-1'), debit('tx-2')])).toEqual(['2026-10-24', '2026-10-24'])
    expect(await leftOn([both[0]], [debit('tx-1'), debit('tx-2', { amount: 30000 })])).toEqual([null])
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

  it('has nothing to ask of an ordinary run nor of one whose salaries were paid, and finds no run of another company', async () => {
    const db = books([order('o-a', 'Anna', 'executed')])
    const nothing = { asked: [], open: [], file_made_on: null }
    expect(await readEarlierPay(ctxOf(db), 'run-0')).toEqual(nothing)
    expect(await readEarlierPay(ctxOf(db), 'run-1')).toEqual(nothing)
    expect(await readEarlierPay({ ...ctxOf(db), companyId: 'company-2' }, 'run-1')).toBeNull()
  })

  it('does not ask of somebody the correction has nothing left to pay whatever the answer, and shows an answer that was given', async () => {
    const refused = [order('o-a', 'Anna', 'rejected')]
    const removed = [pay('run-0', 'Anna', 30000)]
    expect(await askedOf(refused, { pays: removed })).toEqual([])
    expect(await askedOf(refused, { pays: [...removed, pay('run-1', 'Anna', 0)] })).toEqual([])
    expect(await askedOf(refused, { pays: removed, events: [said('o-a', 30000)] })).toMatchObject([{ net: 0, left: -30000 }])
    // Paid all of it here already.
    expect(await askedOf([...refused, order('o-1', 'Anna', 'approved', { salary_run_id: 'run-1', amount: '31000.00' })])).toEqual([])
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
    for (const status of ['approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted']) {
      expect(await left(0, paidHere(status, '1000.00'))).toEqual([30000, { amount: 1000, executed: false }])
    }
    // Nobody has approved a draft, and paying the correction replaces it.
    expect(await left(0, paidHere('draft', '1000.00'))).toEqual([31000, null])
    expect(await left(30000, paidHere('executed', '1000.00'))).toEqual([0, { amount: 1000, executed: true }])
    expect(await left(30000, paidHere('executed', '31000.00'))).toEqual([-30000, { amount: 31000, executed: true }])
    // One that ended pays nothing, nor does a colleague's.
    expect(await left(30000, paidHere('rejected', '1000.00'), order('o-2', 'Bertil', 'executed', { salary_run_id: 'run-1' }))).toEqual([1000, null])
  })

  it('takes the correction\'s payment file to pay what was left when it was made, and an answer given since to count it', async () => {
    const withFile = async (amount: number, payment_file_generated_at: string, ...here: Row[]) => {
      const runs = [RUNS[0], { ...RUNS[1], payment_file_generated_at }]
      const known = await readEarlierPay(ctxOf(books([order('o-a', 'Anna', 'rejected'), ...here], { events: [said('o-a', amount)], runs })), 'run-1')
      return [known!.asked[0].by_file, known!.asked[0].left, known!.file_made_on]
    }
    expect(await withFile(30000, '2026-10-26T23:00:00Z')).toEqual([1000, 0, '2026-10-27'])
    expect(await withFile(32000, '2026-10-26T23:00:00Z')).toEqual([0, -1000, '2026-10-27'])
    expect(await withFile(1000, '2026-10-25T08:00:00Z')).toEqual([0, 30000, '2026-10-25'])
    // A bank payment made after the file, once somebody had said that it was not used, and refused too.
    const again = (created_at: string) => order('o-1', 'Anna', 'rejected', { salary_run_id: 'run-1', amount: '1000.00', created_at })
    expect(await withFile(30000, '2026-10-26T23:00:00Z', again('2026-10-27T08:00:00Z'))).toEqual([0, 1000, '2026-10-27'])
    expect(await withFile(30000, '2026-10-26T23:00:00Z', again('2026-10-26T09:00:00Z'))).toEqual([1000, 0, '2026-10-27'])
  })

  it('asks one question of an employee whose payments ended on several of the runs, until every one of them is answered here', async () => {
    const runs = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'approved' })]
    const orders = [order('o-0', 'Anna', 'rejected'), order('o-1', 'Anna', 'cancelled', { salary_run_id: 'run-1', amount: '1000.00' })]
    const asked = async (events: Row[]) =>
      (await readEarlierPay(ctxOf(books(orders, { runs, events, pays: [...PAYS, pay('run-2', 'Anna', 31500)] })), 'run-2'))!.asked.map(({ ended, likely, left }) => [
        ended.map((payment) => payment.payment_order_id), likely, left,
      ])
    const both = ['o-1', 'o-0']
    expect(await asked([])).toEqual([[both, [0, 30000, 31000], null]])
    // Said on the correction before this one, or of only one of the two.
    expect(await asked([said('o-0', 0), said('o-1', 0)])).toEqual([[both, expect.anything(), null]])
    expect(await asked([said('o-0', 0, 'run-2')])).toEqual([[both, expect.anything(), null]])
    expect(await asked([said('o-0', 30000, 'run-2'), said('o-1', 30000, 'run-2')])).toEqual([[both, expect.anything(), 1500]])
  })
})

describe('a person who answers what is true and does what the page says', () => {
  /** Anna's salary through a first run and its corrections, drawn from the seed: the books, and what she has truly got. */
  function salaryOf(seed: number) {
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
    let got = 0
    const open = () => orders.filter(({ status }) => status === 'accepted')
    const sum = (of: Row[]) => of.reduce((total, { amount }) => total + Number(amount), 0)
    const ctx = () => ctxOf(books(orders, { runs, pays, events }))

    /** Pays her on the run one way or another; by hand leaves no trace. */
    const payOut = (runId: string, amount: number, way = pick('bank', 'bank', 'bank', 'file', 'hand')) => {
      if (way === 'bank') {
        orders.push(order(`o-${orders.length}`, 'Anna', 'accepted', { salary_run_id: runId, amount, created_at: now() }))
        return way
      }
      if (way === 'file') runs.find(({ id }) => id === runId)!.payment_file_generated_at = now()
      got += amount
      return way
    }
    /** The bank carries out a payment, or refuses or cancels it. */
    const bankAnswers = () => {
      const payment = pick(...open())
      payment.status = pick('executed', 'rejected', 'rejected', 'cancelled')
      if (payment.status === 'executed') got += Number(payment.amount)
      return payment
    }
    return { pick, now, runs, pays, orders, events, open, sum, ctx, payOut, bankAnswers, got: () => got }
  }

  it('leaves the employee with the whole salary and never pays more, whatever became of the payments', async () => {
    for (let seed = 1; seed <= 200; seed++) {
      const { pick, now, runs, pays, orders, events, open, sum, ctx, payOut, bankAnswers, got } = salaryOf(seed)
      const nets = Array.from({ length: pick(2, 3, 4) }, () => pick(0, 28000.5, 30000, 30000, 31000, 31500))
      for (const [i, net] of nets.entries()) {
        const id = `run-${i}`
        const last = i === nets.length - 1
        runs.push(run(id, i > 0 ? `run-${i - 1}` : null, { status: 'approved' }))
        pays.push(pay(id, 'Anna', net))
        /** Paid, or being paid, as far as the books or the person know. */
        let paid = false
        for (let step = 0; ; step++) {
          expect(step).toBeLessThan(50)
          const [anna] = (await readEarlierPay(ctx(), id))!.asked
          const here = orders.filter((payment) => payment.salary_run_id === id)
          const own = here.find(({ status }) => status === 'accepted' || status === 'executed')
          const answer = (amount: number) =>
            anna.ended.forEach(({ payment_order_id }) => events.push({ ...said(payment_order_id, amount, id, now()), id: `e-${events.length}` }))
          const elsewhere = () => got() + sum(open()) - Number(own?.amount ?? 0)
          const before = got() + sum(open())

          const chain = await loadCorrectionPaidBefore(ctx().supabase, COMPANY, { id, corrects_run_id: i > 0 ? `run-${i - 1}` : null })
          if (!chain.ok) throw chain.error
          const payable = payableAmount({ net_salary: net, tax_withheld: 9000, tax_withheld_override: null }, 'emp-Anna', chain.paidBefore)

          // Corrected before all is settled: only while the next correction will ask, for one never paid at all is not told apart from one paid by hand.
          const willAsk = orders.some(({ salary_run_id, status }) => (status === 'rejected' || status === 'cancelled') && !orders.some((other) => other.salary_run_id === salary_run_id && (other.status === 'accepted' || other.status === 'executed')) && !runs.find((r) => r.id === salary_run_id)!.payment_file_generated_at)
          if (!last && willAsk && pick(true, false, false)) break

          if (anna && !anna.said) {
            expect(elsewhere()).toBeGreaterThanOrEqual(anna.by_bank)
            answer(elsewhere())
          } else if (anna && anna.left! > 0) {
            if (own || pick(true, false)) {
              payOut(id, anna.left!, 'hand')
              answer(elsewhere())
            } else {
              expect(payable).toBe(anna.left)
              payOut(id, payable, pick('bank', 'file'))
            }
            expect(got() + sum(open())).toBeCloseTo(net, 2)
          } else if (!anna && !paid && !own && payable > 0) {
            payOut(id, payable)
            paid = true
            expect(got() + sum(open())).toBeLessThanOrEqual(Math.max(net, before))
          } else if (open().length > 0 && (last || pick(true, false))) {
            const answered = bankAnswers()
            if (answered.salary_run_id === id && answered.status !== 'executed') paid = false
          } else break
        }
        if (last) expect([seed, got() >= net]).toEqual([seed, true])
        runs.at(-1)!.status = 'corrected'
      }
    }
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

  it('writes each answer on every payment it is about, through the database function and as the person, and gives back what is known then', async () => {
    const events: Row[] = []
    const wrote = answered({ ok: true }, () => events.push(said('o-a', 0), said('o-b', 30000)))
    const db = books([order('o-a', 'Anna', 'rejected'), order('o-b', 'Bertil', 'rejected'), order('o-c', 'Cecilia', 'rejected')], { events })
    const answers = [{ paymentOrderIds: ['o-a'], amount: 0 }, { paymentOrderIds: ['o-b'], amount: 30000 }]
    expect(await answerEarlierPay(ctxOf(db), { salaryRunId: 'run-1', answers })).toMatchObject({
      ok: true,
      data: { asked: [{ name: 'Anna Berg', left: 31000 }, { name: 'Bertil Berg', left: 1000 }, { name: 'Cecilia Berg', left: null }] },
    })
    expect(wrote()).toEqual({
      p_company_id: COMPANY, p_salary_run_id: 'run-1', p_answers: [{ payment_order_id: 'o-a', amount: 0 }, { payment_order_id: 'o-b', amount: 30000 }], p_user_id: 'user-1',
    })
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
    const answer = (ctx: OperationContext, ...paymentOrderIds: string[]) => answerEarlierPay(ctx, { salaryRunId: 'run-2', answers: [{ paymentOrderIds, amount: 0 }] })
    for (const ids of [['o-0'], ['o-1'], ['o-b'], ['o-x'], ['o-0', 'o-1', 'o-c']]) {
      expect(await answer(ctxOf(db), ...ids)).toMatchObject({ ok: false, code: 'CONFLICT', messageSv: expect.stringMatching(/har ändrats sedan sidan lästes/) })
    }
    expect(await answer({ ...ctxOf(db), companyId: 'company-2' }, 'o-0', 'o-1')).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
    expect(wrote()).toBeUndefined()
    expect(await answer(ctxOf(db), 'o-0', 'o-1')).toMatchObject({ ok: true })
  })

  it('takes no amount below what the bank has paid, or still may', async () => {
    const wrote = answered({ ok: true })
    const runs = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'approved' })]
    const orders = [order('o-0', 'Anna', 'rejected'), order('o-1', 'Anna', 'accepted', { salary_run_id: 'run-1', amount: '1000.00' })]
    const db = books(orders, { runs, pays: [...PAYS, pay('run-2', 'Anna', 31500)] })
    const answer = (amount: number) => answerEarlierPay(ctxOf(db), { salaryRunId: 'run-2', answers: [{ paymentOrderIds: ['o-0'], amount }] })
    expect(await answer(999.99)).toEqual({ ok: false, code: 'VALIDATION_ERROR' })
    expect(wrote()).toBeUndefined()
    expect(await answer(1000)).toMatchObject({ ok: true })
  })

  it('takes no answer on a correction that is itself corrected', async () => {
    answered({ ok: false, code: 'run_corrected' })
    const db = books([order('o-a', 'Anna', 'rejected')])
    const answers = [{ paymentOrderIds: ['o-a'], amount: 0 }]
    expect(await answerEarlierPay(ctxOf(db), { salaryRunId: 'run-1', answers })).toEqual({ ok: false, code: 'SALARY_RUN_ALREADY_CORRECTED' })
  })
})

describe('correctedSalariesToSettle', () => {
  /** run-0 corrected by run-1, and that by run-2: the last one asks. */
  const CHAIN = [run('run-0', null), run('run-1', 'run-0'), run('run-2', 'run-1', { status: 'draft', payment_date: '2026-11-25' })]
  const pays = [...PAYS, ...['Anna', 'Bertil', 'Cecilia'].map((name) => pay('run-2', name, 31500))]
  const settle = async (orders: Row[], { runs = CHAIN, events = [], of = ['run-0', 'run-1'] }: { runs?: Row[]; events?: Row[]; of?: string[] } = {}) => {
    const db = books(orders, { runs, pays, events })
    const { salaries, of: told } = await correctedSalariesToSettle(db.supabase as unknown as SupabaseClient, COMPANY, of)
    return { salaries, told: [...told] }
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
    })
  })

  it('leaves out one with nothing left to pay, and keeps one with something left until it is paid', async () => {
    const orders = [order('o-a', 'Anna', 'rejected'), order('o-b', 'Bertil', 'rejected'), order('o-c', 'Cecilia', 'rejected')]
    const events = [said('o-a', 31500, 'run-2'), said('o-b', 30000, 'run-2'), said('o-c', 40000, 'run-2')]
    const bertil = { ...salary, employee_id: 'emp-Bertil', payee_name: 'Bertil Berg', answered: true }
    expect((await settle(orders, { events })).salaries).toEqual([{ ...bertil, amount: 1500 }])
    const paid = order('o-2', 'Bertil', 'approved', { salary_run_id: 'run-2', amount: '1500.00' })
    expect((await settle([...orders, paid], { events })).salaries).toEqual([])
    // Part of it is being paid and nobody has said the rest: the most that can be left is less by it.
    expect((await settle([orders[1], paid])).salaries).toEqual([{ ...bertil, answered: false, amount: 30000 }])
    // Said of the correction before, which has been corrected since: asked again.
    expect((await settle([orders[1]], { events: [said('o-b', 0)] })).salaries).toEqual([{ ...bertil, answered: false, amount: 31500 }])
  })

  it('has nothing to say of a run whose correction has been deleted, and reads no other company\'s runs', async () => {
    const orders = [order('o-a', 'Anna', 'rejected')]
    const nothing = { salaries: [], told: [] }
    expect(await settle(orders, { runs: [CHAIN[0]], of: ['run-0'] })).toEqual(nothing)
    expect(await settle(orders, { runs: [CHAIN[0], run('run-1', 'run-0', { company_id: 'company-2', status: 'draft' })], of: ['run-0'] })).toEqual(nothing)
    // The last correction is corrected too, by one that was deleted.
    expect(await settle(orders, { runs: CHAIN.slice(0, 2) })).toEqual(nothing)
  })
})
