import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import type { EarlierPayAnswer, PaymentOrderStatus } from '@/lib/payments/orders/status'
import { effectiveNetPayout } from '../effective-net'
import {
  earlierPayUnknown,
  loadCorrectionPaidBefore,
  openEarlierPaySentencesSv,
  overpaidEmployees,
  overpaidSentenceSv,
  paidBeforeFromChain,
  payableAmount,
  type CorrectionPaidBefore,
  type EarlierPayRow,
} from '../payable'

const COMPANY = 'company-1'

function row(employee_id: string, net: number, name = employee_id, tax = 0, override: number | null = null) {
  return { employee_id, name, net_salary: net, tax_withheld: tax, tax_withheld_override: override }
}

/** The same with its bank payment, of the whole net unless an amount is given. */
function paidBy(
  status: PaymentOrderStatus,
  of: ReturnType<typeof row>,
  { answer = null, amount = of.net_salary, answer_lost = false }: { answer?: EarlierPayAnswer | null; amount?: number; answer_lost?: boolean } = {},
): EarlierPayRow {
  return { ...of, payment: { id: `${status}-${of.employee_id}-${amount}`, salary_run_id: 'run-0', status, amount, answer_lost, answer } }
}

/** The same with what its run's payment file pays the employee, 0 when it leaves them out. */
const filedAs = (amount: number, of: ReturnType<typeof row>): EarlierPayRow => ({ ...of, filed: amount })

/** Each run's roster, the corrected run first. */
function chainOf(...runs: EarlierPayRow[][]): CorrectionPaidBefore {
  return { correctsRunId: 'run-0', chainRunIds: runs.map((_, i) => `run-${i}`), ...paidBeforeFromChain(runs) }
}

describe('payableAmount', () => {
  it('pays an ordinary run its effective net, the figure every payment path wrote before', () => {
    // Every pair of whole-öre net and tax override the old formula saw: the
    // rule must give the same number, byte for byte.
    const samples: Array<[number, number, number | null]> = [
      [28291, 6709, null],
      [27866, 7134, 7000],
      [0, 0, null],
      [12345.67, 3456.78, 3000.01],
      [10.07, 0.01, 0.02],
      [-150.5, 0, null],
    ]
    for (const [net, tax, override] of samples) {
      const input = { net_salary: net, tax_withheld: tax, tax_withheld_override: override }
      const before = Math.round(effectiveNetPayout(input) * 100) / 100
      expect(payableAmount(input, 'e', null)).toBe(before)
    }
  })

  it('pays a correction the difference against what the corrected run paid', () => {
    const paid = chainOf([row('anna', 28291)])
    expect(payableAmount(row('anna', 29291.5), 'anna', paid)).toBe(1000.5)
    // Unchanged: nothing to pay.
    expect(payableAmount(row('anna', 28291), 'anna', paid)).toBe(0)
    // Lower: an overpayment, negative.
    expect(payableAmount(row('anna', 27000), 'anna', paid)).toBe(-1291)
  })

  it('reads the effective net on both sides, a tax override included', () => {
    // Original paid 27 866 + (7 134 - 7 000) = 28 000; the correction drops the override.
    const paid = chainOf([row('bertil', 27866, 'Bertil', 7134, 7000)])
    expect(payableAmount(row('bertil', 28500, 'Bertil', 7134, null), 'bertil', paid)).toBe(500)
  })

  it('pays an employee new on the correction the full net', () => {
    const paid = chainOf([row('anna', 28291)])
    expect(payableAmount(row('david', 21000), 'david', paid)).toBe(21000)
  })

  it('over a chain of two corrections pays only what neither earlier run paid', () => {
    // R0 paid 30 000; C1 raised it to 31 000 (paid 1 000); C2 is 31 500.
    const paid = chainOf([row('anna', 31000)], [row('anna', 30000)])
    expect(payableAmount(row('anna', 31500), 'anna', paid)).toBe(500)
  })

  it('never pays back what an earlier correction lowered: the employee still holds the higher amount', () => {
    // R0 paid 30 000; C1 lowered it to 29 000 and paid nothing back; C2 is 30 000 again.
    const paid = chainOf([row('anna', 29000)], [row('anna', 30000)])
    expect(payableAmount(row('anna', 30000), 'anna', paid)).toBe(0)
    expect(payableAmount(row('anna', 30200), 'anna', paid)).toBe(200)
  })
})

describe('paidBeforeFromChain', () => {
  it('takes the largest effective net per employee, never below zero, when no bank payment says otherwise', () => {
    const paid = paidBeforeFromChain([
      [row('anna', 100, 'Anna'), row('cecilia', -50, 'Cecilia')],
      [row('anna', 300, 'Anna')],
      [row('anna', 200, 'Anna')],
    ])
    expect(Object.fromEntries(paid.byEmployee)).toEqual({
      anna: { amount: 300, name: 'Anna' },
      cecilia: { amount: 0, name: 'Cecilia' },
    })
    expect([paid.open, paid.ended]).toEqual([[], []])
  })

  const anna = row('anna', 30000, 'Anna Andersson')
  const paidOf = (...runs: EarlierPayRow[][]) => paidBeforeFromChain(runs).byEmployee.get('anna')!.amount

  it('counts a payment the bank made or still may make, and names the ones it has not made yet', () => {
    expect(paidBeforeFromChain([[paidBy('executed', anna)]])).toMatchObject({ open: [], ended: [] })
    expect(paidOf([paidBy('executed', anna)])).toBe(30000)
    for (const status of ['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'] as const) {
      const paid = paidBeforeFromChain([[paidBy(status, anna)]])
      expect(paid.byEmployee.get('anna')?.amount).toBe(30000)
      expect(paid.open).toEqual([{ payment_order_id: `${status}-anna-30000`, salary_run_id: 'run-0', employee_id: 'anna', name: 'Anna Andersson', amount: 30000, answer_lost: false }])
      expect(paid.ended).toEqual([])
    }
    // The bank never answered whether it has this one: counted, and told apart.
    expect(paidBeforeFromChain([[paidBy('submitted', anna, { answer_lost: true })]])).toMatchObject({ open: [{ amount: 30000, answer_lost: true }], ended: [] })
  })

  it('asks about a payment that was refused, failed or cancelled, and counts it by the answer', () => {
    for (const status of ['rejected', 'failed', 'cancelled'] as const) {
      const asked = { payment_order_id: `${status}-anna-30000`, salary_run_id: 'run-0', employee_id: 'anna', name: 'Anna Andersson', amount: 30000 }
      expect(paidBeforeFromChain([[paidBy(status, anna)]])).toMatchObject({ open: [], ended: [{ ...asked, answer: null }] })
      expect(paidOf([paidBy(status, anna, { answer: 'paid_elsewhere' })])).toBe(30000)
      expect(paidBeforeFromChain([[paidBy(status, anna, { answer: 'not_paid' })]])).toMatchObject({ ended: [{ ...asked, answer: 'not_paid' }] })
      expect(paidOf([paidBy(status, anna, { answer: 'not_paid' })])).toBe(0)
    }
  })

  it('adds up only what the bank paid from a salary that has not come on', () => {
    const raised = row('anna', 31000, 'Anna Andersson')
    const notPaid = paidBy('rejected', anna, { answer: 'not_paid' })
    // The correction paid the difference alone, as it did before it asked: 30 000 is still missing.
    expect(paidOf([paidBy('executed', raised, { amount: 1000 })], [notPaid])).toBe(1000)
    // One with no payment on record is not taken to have paid what was missing.
    expect(paidOf([raised], [notPaid])).toBe(0)
    // The salary came another way after all: the correction brought it to its own net.
    expect(paidOf([paidBy('executed', raised, { amount: 1000 })], [paidBy('rejected', anna, { answer: 'paid_elsewhere' })])).toBe(31000)
  })

  it('takes a payment of the whole net as all there is to know: nothing before it had come', () => {
    const raised = row('anna', 31000, 'Anna Andersson')
    const paid = paidBeforeFromChain([[paidBy('executed', raised)], [paidBy('rejected', anna)]])
    expect(paid.byEmployee.get('anna')?.amount).toBe(31000)
    expect(paid.ended).toEqual([])
    // That one refused as well: both are asked about.
    expect(paidBeforeFromChain([[paidBy('rejected', raised)], [paidBy('rejected', anna)]]).ended.map((pay) => pay.amount)).toEqual([30000, 31000])
  })

  it('adds what a payment file pays to a salary that has not come on, and nothing for an employee it leaves out', () => {
    const raised = row('anna', 31000, 'Anna Andersson')
    const notPaid = paidBy('rejected', anna, { answer: 'not_paid' })
    // The file of the correction was made before the bank refused the salary: it paid the difference alone.
    expect(paidOf([filedAs(1000, raised)], [notPaid])).toBe(1000)
    expect(paidOf([filedAs(0, raised)], [notPaid])).toBe(0)
    // One made before files said what they pay is no trace of having paid what was missing.
    expect(paidOf([raised], [notPaid])).toBe(0)
    // With nothing missing before it the run's net is what the employee has, whatever the file paid of it.
    expect(paidOf([filedAs(1000, raised)], [row('anna', 30000)])).toBe(31000)
    expect(paidOf([filedAs(1000, raised)], [paidBy('rejected', anna, { answer: 'paid_elsewhere' })])).toBe(31000)
  })

  it('takes a payment file of the whole net as all there is to know, so nobody is asked again or paid again', () => {
    const raised = row('anna', 31000, 'Anna Andersson')
    // Answered "not paid" on the correction the file paid, which holds there alone: unanswered to the next one.
    const paid = paidBeforeFromChain([[filedAs(31000, raised)], [paidBy('rejected', anna)]])
    expect(paid.byEmployee.get('anna')?.amount).toBe(31000)
    expect(paid.ended).toEqual([])
    expect(earlierPayUnknown([row('anna', 31500)], chainOf([filedAs(31000, raised)], [paidBy('rejected', anna)]))).toEqual([])
    // A net lowered under what the bank refused: the file paid all of the lower one.
    expect(paidOf([filedAs(29000, row('anna', 29000))], [paidBy('rejected', anna)])).toBe(29000)
    // Leaving an employee out of the file wipes nothing: the refused salary is still asked about.
    expect(paidBeforeFromChain([[filedAs(0, row('anna', 0))], [paidBy('rejected', anna)]]).ended).toHaveLength(1)
  })

  it('never counts more than the highest net, nor less than nothing, whatever became of the payments', () => {
    const states: PaymentOrderStatus[] = ['draft', 'accepted', 'executed', 'rejected', 'cancelled']
    const answers: Array<EarlierPayAnswer | null> = [null, 'paid_elsewhere', 'not_paid']
    const runs = [28000, 30000, 31000].flatMap((net): EarlierPayRow[] => [
      row('anna', net),
      ...[0, 1000, net].map((amount) => filedAs(amount, row('anna', net))),
      ...states.flatMap((status) => answers.flatMap((answer) => [paidBy(status, row('anna', net), { answer }), paidBy(status, row('anna', net), { answer, amount: 1000 })])),
    ])
    for (const newest of runs) {
      for (const oldest of runs) {
        const paid = paidOf([newest], [oldest])
        expect(paid).toBeGreaterThanOrEqual(0)
        expect(paid).toBeLessThanOrEqual(Math.max(newest.net_salary, oldest.net_salary))
      }
    }
  })
})

describe('earlierPayUnknown', () => {
  const anna = row('anna', 30000, 'Anna Andersson')
  const bertil = row('bertil', 20000, 'Bertil Berg')

  it('names each employee once, by name, whose earlier salary nobody has answered for', () => {
    const paid = chainOf([paidBy('failed', bertil), paidBy('rejected', anna)], [paidBy('cancelled', anna)])
    expect(earlierPayUnknown([bertil, anna], paid)).toEqual([
      { employee_id: 'anna', name: 'Anna Andersson' },
      { employee_id: 'bertil', name: 'Bertil Berg' },
    ])
  })

  it('names nobody once it is answered, nor an employee the correction pays nothing', () => {
    const paid = chainOf([paidBy('rejected', anna, { answer: 'not_paid' }), paidBy('rejected', bertil)])
    expect(earlierPayUnknown([anna], paid)).toEqual([])
    expect(earlierPayUnknown([row('bertil', 0)], paid)).toEqual([])
    expect(earlierPayUnknown([anna, bertil], null)).toEqual([])
  })
})

describe('overpaidEmployees', () => {
  it('is empty for an ordinary run', () => {
    expect(overpaidEmployees([row('anna', -10)], null)).toEqual([])
  })

  it('names an employee whose corrected net is lower and one removed from the correction, by name', () => {
    const paid = chainOf([row('anna', 28291, 'Anna Andersson'), row('bertil', 28000, 'Bertil Berg'), row('cecilia', 0, 'Cecilia Ceder')])
    const onCorrection = [row('anna', 27000.25, 'Anna Andersson'), row('david', 100, 'David Dahl')]
    expect(overpaidEmployees(onCorrection, paid)).toEqual([
      { employee_id: 'anna', name: 'Anna Andersson', amount: 1290.75 },
      // Removed: everything paid before was too much. Cecilia was paid nothing.
      { employee_id: 'bertil', name: 'Bertil Berg', amount: 28000 },
    ])
  })

  it('names nobody whose earlier salary may never have come', () => {
    const [anna, bertil] = [row('anna', 28291, 'Anna Andersson'), row('bertil', 28000, 'Bertil Berg')]
    const lowered = [row('anna', 27000, 'Anna Andersson')]
    expect(overpaidEmployees(lowered, chainOf([paidBy('rejected', anna), paidBy('rejected', bertil)]))).toEqual([])
    expect(overpaidEmployees(lowered, chainOf([paidBy('rejected', anna, { answer: 'not_paid' }), paidBy('rejected', bertil, { answer: 'not_paid' })]))).toEqual([])
    expect(overpaidEmployees(lowered, chainOf([paidBy('rejected', anna, { answer: 'paid_elsewhere' })]))).toEqual([
      { employee_id: 'anna', name: 'Anna Andersson', amount: 1291 },
    ])
  })
})

describe('openEarlierPaySentencesSv', () => {
  const pay = (name: string, amount: number, answer_lost = false) => ({ payment_order_id: name, salary_run_id: 'run-0', employee_id: name, name, amount, answer_lost })
  const said = (...open: Array<ReturnType<typeof pay>>) => openEarlierPaySentencesSv(open, (amount) => `${amount} kr`)

  it('names the earlier payments the bank has not made, and what to do when the correction should pay it all', () => {
    expect(said()).toEqual([])
    expect(said(pay('Anna Andersson', 30000))).toEqual([
      'Den tidigare körningens betalning till Anna Andersson (30000 kr) är inte genomförd än. Rättelsen räknar med den och betalar bara skillnaden. Ska rättelsen betala hela lönen, avbryt den tidigare betalningen först.',
    ])
    expect(said(pay('Anna', 1), pay('Bertil', 2))).toEqual([
      expect.stringMatching(/^Den tidigare körningens betalningar till Anna \(1 kr\), Bertil \(2 kr\) är inte genomförda än\. Rättelsen räknar med dem /),
    ])
  })

  it('tells one the bank never answered about apart: it cannot be cancelled, only settled by who has looked in the bank', () => {
    expect(said(pay('Anna', 1), pay('Bertil', 2, true))).toEqual([
      expect.stringContaining('betalning till Anna (1 kr) är inte genomförd än'),
      'Banken svarade aldrig på om den tidigare körningens betalning till Bertil (2 kr) kom fram. Finns den inte i internetbanken, välj Hantera under Betalningar. Rättelsen räknar med den tills dess och betalar bara skillnaden.',
    ])
    expect(said(pay('Anna', 1, true), pay('Bertil', 2, true))).toEqual([expect.stringMatching(/betalningar till Anna \(1 kr\), Bertil \(2 kr\) kom fram\. Finns de inte .* räknar med dem tills dess/)])
  })
})

describe('overpaidSentenceSv', () => {
  it('names every overpaid employee and amount in one sentence and claims nothing about deducting it', () => {
    const sentence = overpaidSentenceSv(
      [
        { employee_id: 'anna', name: 'Anna Andersson', amount: 1290.75 },
        { employee_id: 'bertil', name: 'Bertil Berg', amount: 300 },
      ],
      (amount) => `${amount} kr`,
    )
    expect(sentence).toBe(
      'Enligt rättelsen har Anna Andersson (1290.75 kr), Bertil Berg (300 kr) fått för mycket utbetalt; det ingår inte i betalningen och dras inte av automatiskt, så hantera det separat.',
    )
    expect(overpaidSentenceSv([], String)).toBeNull()
  })
})

describe('loadCorrectionPaidBefore', () => {
  it('reads nothing for an ordinary run', async () => {
    const db = createTableMockSupabase({})
    expect(await loadCorrectionPaidBefore(db.supabase as never, COMPANY, { id: 'run-1', corrects_run_id: null })).toEqual({
      ok: true,
      paidBefore: null,
    })
    expect(db.tables()).toEqual([])
  })

  it('walks the chain up to the first ordinary run and reads every roster of it, company-scoped', async () => {
    const runs: Record<string, string | null> = { 'run-c1': 'run-0', 'run-0': null }
    const db = createTableMockSupabase({
      salary_runs: (calls) => {
        const id = calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1] as string
        return { data: id in runs ? { id, corrects_run_id: runs[id] } : null }
      },
      salary_run_employees: {
        data: [
          { id: 'sre-1', salary_run_id: 'run-0', employee_id: 'anna', net_salary: '30000.00', tax_withheld: '9000.00', tax_withheld_override: null, employee: { first_name: 'Anna', last_name: 'Andersson' } },
          { id: 'sre-2', salary_run_id: 'run-c1', employee_id: 'anna', net_salary: '31000.00', tax_withheld: '9500.00', tax_withheld_override: null, employee: { first_name: 'Anna', last_name: 'Andersson' } },
          { id: 'sre-3', salary_run_id: 'run-0', employee_id: 'bertil', net_salary: '20000.00', tax_withheld: '5000.00', tax_withheld_override: '4000.00', employee: { first_name: 'Bertil', last_name: 'Berg' } },
        ],
      },
    })
    const result = await loadCorrectionPaidBefore(db.supabase as never, COMPANY, { id: 'run-c2', corrects_run_id: 'run-c1' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.paidBefore?.correctsRunId).toBe('run-c1')
    expect(result.paidBefore?.chainRunIds).toEqual(['run-c1', 'run-0'])
    expect(Object.fromEntries(result.paidBefore!.byEmployee)).toEqual({
      anna: { amount: 31000, name: 'Anna Andersson' },
      bertil: { amount: 21000, name: 'Bertil Berg' },
    })
    expect(db.findCalls('salary_runs', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(db.findCall('salary_run_employees', 'in')).toEqual(['salary_run_id', ['run-c1', 'run-0']])
    expect(db.findCalls('salary_run_employees', 'eq')).toContainEqual(['company_id', COMPANY])
  })

  it('refuses rather than guesses when the corrected run cannot be read, or the chain loops', async () => {
    const missing = createTableMockSupabase({ salary_runs: { data: null } })
    expect((await loadCorrectionPaidBefore(missing.supabase as never, COMPANY, { id: 'run-c1', corrects_run_id: 'run-0' })).ok).toBe(false)

    const loop = createTableMockSupabase({
      salary_runs: (calls) => {
        const id = calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1] as string
        return { data: { id, corrects_run_id: id === 'run-a' ? 'run-b' : 'run-a' } }
      },
    })
    expect((await loadCorrectionPaidBefore(loop.supabase as never, COMPANY, { id: 'run-c', corrects_run_id: 'run-a' })).ok).toBe(false)

    const failing = createTableMockSupabase({
      salary_runs: { data: { id: 'run-0', corrects_run_id: null } },
      salary_run_employees: { data: null, error: { message: 'timeout', code: '57014' } },
    })
    expect((await loadCorrectionPaidBefore(failing.supabase as never, COMPANY, { id: 'run-c1', corrects_run_id: 'run-0' })).ok).toBe(false)
  })

  /** Anna's 30 000 on run-0, which run-c1 corrects to 31 000 and run-c2 again. */
  const books = (
    orders: Array<Record<string, unknown>>,
    events: Array<Record<string, unknown>> = [],
    run: Record<string, unknown> = {},
    { correction = {}, files = [] }: { correction?: Record<string, unknown>; files?: Array<Record<string, unknown>> } = {},
  ) =>
    createRowsMockSupabase({
      salary_runs: [
        { id: 'run-0', company_id: COMPANY, corrects_run_id: null, payment_file_generated_at: null, ...run },
        { id: 'run-c1', company_id: COMPANY, corrects_run_id: 'run-0', payment_file_generated_at: null, ...correction },
      ],
      salary_payment_files: files,
      salary_run_employees: [
        { id: 'sre-1', company_id: COMPANY, salary_run_id: 'run-0', employee_id: 'anna', net_salary: '30000.00', tax_withheld: '9000.00', tax_withheld_override: null, employee: { first_name: 'Anna', last_name: 'Andersson' } },
        { id: 'sre-2', company_id: COMPANY, salary_run_id: 'run-c1', employee_id: 'anna', net_salary: '31000.00', tax_withheld: '9500.00', tax_withheld_override: null, employee: { first_name: 'Anna', last_name: 'Andersson' } },
      ],
      payment_orders: orders,
      payment_order_events: events,
    })
  const order = (id: string, status: PaymentOrderStatus, created_at: string, overrides: Record<string, unknown> = {}) => ({
    id, company_id: COMPANY, purpose: 'salary', salary_run_id: 'run-0', employee_id: 'anna', status, amount: '30000.00', outcome_unknown_at: null, created_at, ...overrides,
  })
  const said = (id: string, payment_order_id: string, event_type: string, occurred_at: string, salary_run_id = 'run-c1') => ({
    id, company_id: COMPANY, payment_order_id, event_type, occurred_at, detail: { salary_run_id },
  })
  const paidBeforeOf = async (db: ReturnType<typeof books>, correction = { id: 'run-c1', corrects_run_id: 'run-0' }) => {
    const result = await loadCorrectionPaidBefore(db.supabase as never, COMPANY, correction)
    if (!result.ok) throw result.error
    return result.paidBefore!
  }

  it('lets the payment that paid a salary, or still may, speak for it, else the newest that ended', async () => {
    const refused = order('o1', 'rejected', '2026-10-22T08:00:00Z')
    const again = (status: PaymentOrderStatus) => order('o2', status, '2026-10-23T08:00:00Z')

    expect((await paidBeforeOf(books([refused, again('executed')]))).ended).toEqual([])
    expect((await paidBeforeOf(books([refused, again('accepted')]))).open.map((pay) => pay.payment_order_id)).toEqual(['o2'])
    expect((await paidBeforeOf(books([refused, again('cancelled')]))).ended.map((pay) => pay.payment_order_id)).toEqual(['o2'])
    // Made after the one that stands: an older, open payment still speaks.
    expect((await paidBeforeOf(books([order('o1', 'accepted', '2026-10-22T08:00:00Z'), again('cancelled')]))).open.map((pay) => pay.payment_order_id)).toEqual(['o1'])
    // Another employee's, another company's and another purpose's payments say nothing.
    const others = [
      order('o3', 'rejected', '2026-10-22T08:00:00Z', { employee_id: 'bertil' }),
      order('o4', 'rejected', '2026-10-22T08:00:00Z', { company_id: 'company-2' }),
      order('o5', 'rejected', '2026-10-22T08:00:00Z', { purpose: 'expense_payout' }),
    ]
    expect(await paidBeforeOf(books(others))).toMatchObject({ open: [], ended: [] })
  })

  it('takes a payment file made after a refused payment as what paid the salary, and one made before it not', async () => {
    const refused = [order('o1', 'rejected', '2026-10-22T08:00:00Z')]
    expect((await paidBeforeOf(books(refused, [], { payment_file_generated_at: '2026-10-22T09:00:00+00:00' }))).ended).toEqual([])
    expect((await paidBeforeOf(books(refused, [], { payment_file_generated_at: '2026-10-22T07:00:00+00:00' }))).ended).toHaveLength(1)
    // A live payment speaks whatever file there is.
    const live = [order('o1', 'accepted', '2026-10-22T08:00:00Z')]
    expect((await paidBeforeOf(books(live, [], { payment_file_generated_at: '2026-10-22T09:00:00+00:00' }))).open).toHaveLength(1)
  })

  it('counts what the newest payment file of a run says it pays, while the run still has one', async () => {
    const refused = [order('o1', 'rejected', '2026-10-22T08:00:00Z')]
    const notPaid = [said('e1', 'o1', 'not_paid', '2026-10-24T08:00:00Z', 'run-c2')]
    const later = { id: 'run-c2', corrects_run_id: 'run-c1' }
    const at = '2026-10-23T09:00:00+00:00'
    const file = (id: string, payouts: Record<string, number> | null, overrides: Record<string, unknown> = {}) => ({
      id, company_id: COMPANY, salary_run_id: 'run-c1', generated_at: at, payouts, ...overrides,
    })
    const paidWith = async (files: Array<Record<string, unknown>>, made: string | null = at) =>
      (await paidBeforeOf(books(refused, notPaid, {}, { correction: { payment_file_generated_at: made }, files }), later)).byEmployee.get('anna')?.amount

    expect(await paidWith([file('f1', { anna: 1000 })])).toBe(1000)
    expect(await paidWith([file('f1', { bertil: 20000 })])).toBe(0)
    // A new version replaced the first, which was never approved in the bank.
    expect(await paidWith([file('f1', { anna: 500 }, { generated_at: '2026-10-23T08:00:00+00:00' }), file('f2', { anna: 1000 })])).toBe(1000)
    // One from before files said what they pay, another run's, another company's, and one taken back with the approval.
    expect(await paidWith([file('f1', null)])).toBe(0)
    expect(await paidWith([file('f1', { anna: 1000 }, { salary_run_id: 'run-9' }), file('f2', { anna: 1000 }, { company_id: 'company-2' })])).toBe(0)
    expect(await paidWith([file('f1', { anna: 1000 })], null)).toBe(0)
  })

  it('tells a payment whose answer the bank never gave from one on its way', async () => {
    const [lost] = (await paidBeforeOf(books([order('o1', 'submitted', '2026-10-22T08:00:00Z', { outcome_unknown_at: '2026-10-22T08:01:00Z' })]))).open
    expect(lost).toEqual({ payment_order_id: 'o1', salary_run_id: 'run-0', employee_id: 'anna', name: 'Anna Andersson', amount: 30000, answer_lost: true })
  })

  it('reads the newest answer: paid holds for good, not paid only on the correction it was given on', async () => {
    const refused = [order('o1', 'rejected', '2026-10-22T08:00:00Z')]
    const answerOn = async (events: Array<Record<string, unknown>>, correction?: { id: string; corrects_run_id: string }) =>
      (await paidBeforeOf(books(refused, events), correction)).ended[0]?.answer
    const later = { id: 'run-c2', corrects_run_id: 'run-c1' }

    expect(await answerOn([])).toBeNull()
    expect(await answerOn([said('e1', 'o1', 'not_paid', '2026-10-24T08:00:00Z')])).toBe('not_paid')
    expect(await answerOn([said('e1', 'o1', 'not_paid', '2026-10-24T08:00:00Z'), said('e2', 'o1', 'paid_elsewhere', '2026-10-25T08:00:00Z')])).toBe('paid_elsewhere')
    expect(await answerOn([said('e1', 'o1', 'paid_elsewhere', '2026-10-24T08:00:00Z')], later)).toBe('paid_elsewhere')
    expect(await answerOn([said('e1', 'o1', 'not_paid', '2026-10-24T08:00:00Z')], later)).toBeNull()
    // Any other event of the payment is no answer.
    expect(await answerOn([said('e1', 'o1', 'status_changed', '2026-10-24T08:00:00Z')])).toBeNull()
  })

  it('refuses rather than guesses when the payments, the answers or the payment files cannot be read', async () => {
    for (const table of ['payment_orders', 'payment_order_events', 'salary_payment_files']) {
      const db = books([order('o1', 'rejected', '2026-10-22T08:00:00Z')], [], { payment_file_generated_at: '2026-10-22T07:00:00+00:00' })
      db.setTable(table, { data: null, error: { message: 'timeout', code: '57014' } })
      expect((await loadCorrectionPaidBefore(db.supabase as never, COMPANY, { id: 'run-c1', corrects_run_id: 'run-0' })).ok).toBe(false)
    }
  })
})
