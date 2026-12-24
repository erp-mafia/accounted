import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import type { PaymentOrderStatus } from '@/lib/payments/orders/status'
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
  { said = null, amount = of.net_salary, answer_lost = false }: { said?: number | null; amount?: number; answer_lost?: boolean } = {},
): EarlierPayRow {
  return {
    ...of,
    payment: {
      id: `${status}-${of.employee_id}-${amount}`,
      salary_run_id: 'run-0',
      status,
      amount,
      created_at: '2026-10-22T08:00:00Z',
      answer_lost,
      said: said === null ? null : { amount: said, at: '2026-10-24T08:00:00Z' },
    },
  }
}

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
    const paid = chainOf([paidBy('executed', row('anna', 28291))])
    expect(payableAmount(row('anna', 29291.5), 'anna', paid)).toBe(1000.5)
    // Unchanged: nothing to pay.
    expect(payableAmount(row('anna', 28291), 'anna', paid)).toBe(0)
    // Lower: an overpayment, negative.
    expect(payableAmount(row('anna', 27000), 'anna', paid)).toBe(-1291)
  })

  it('reads the effective net on both sides, a tax override included', () => {
    // Original paid 27 866 + (7 134 - 7 000) = 28 000; the correction drops the override.
    const paid = chainOf([paidBy('executed', row('bertil', 27866, 'Bertil', 7134, 7000), { amount: 28000 })])
    expect(payableAmount(row('bertil', 28500, 'Bertil', 7134, null), 'bertil', paid)).toBe(500)
  })

  it('pays an employee new on the correction the full net', () => {
    const paid = chainOf([paidBy('executed', row('anna', 28291))])
    expect(payableAmount(row('david', 21000), 'david', paid)).toBe(21000)
  })

  it('over a chain of two corrections pays only what neither earlier run paid', () => {
    // R0 paid 30 000; C1 raised it to 31 000 (paid 1 000); C2 is 31 500.
    const paid = chainOf([paidBy('executed', row('anna', 31000), { amount: 1000 })], [paidBy('executed', row('anna', 30000))])
    expect(payableAmount(row('anna', 31500), 'anna', paid)).toBe(500)
  })

  it('never pays back what an earlier correction lowered: the employee still holds the higher amount', () => {
    // R0 paid 30 000; C1 lowered it to 29 000 and paid nothing back; C2 is 30 000 again.
    const paid = chainOf([row('anna', 29000)], [paidBy('executed', row('anna', 30000))])
    expect(payableAmount(row('anna', 30000), 'anna', paid)).toBe(0)
    expect(payableAmount(row('anna', 30200), 'anna', paid)).toBe(200)
  })
})

describe('paidBeforeFromChain', () => {
  const anna = row('anna', 30000, 'Anna Andersson')
  const raised = row('anna', 31000, 'Anna Andersson')
  const lowered = row('anna', 28000, 'Anna Andersson')
  /** What Anna was paid by the runs, the corrected run first. */
  const paidTo = (...runs: EarlierPayRow[]) => paidBeforeFromChain(runs.map((run) => [run])).byEmployee.get('anna')!

  it('counts nothing of a pay that no bank payment has made, and asks: the run was perhaps never paid', () => {
    const nothing = { ended: [], by_bank: 0, said: null, files: [] }
    expect(paidTo(anna)).toEqual({ amount: 0, name: 'Anna Andersson', asked: { ...nothing, likely: [0, 30000], salary: 30000 } })
    // A payment file is no proof: nobody knows whether the bank got it.
    expect(paidTo({ ...anna, file_made_at: '2026-10-22T07:00:00+00:00' })).toMatchObject({ amount: 0, asked: { files: ['2026-10-22T07:00:00+00:00'] } })
    // Nor is a correction, whatever it did to the salary.
    expect(paidTo(raised, anna)).toMatchObject({ amount: 0, asked: { ...nothing, likely: [0, 30000, 31000], salary: null } })
    // The bank made part of it, and nobody knows of the rest.
    expect(paidTo(raised, paidBy('executed', anna))).toMatchObject({ amount: 30000, asked: { ...nothing, by_bank: 30000, likely: [30000, 31000] } })
    expect(paidTo(paidBy('accepted', raised, { amount: 1000 }), anna)).toMatchObject({ amount: 1000, asked: { ...nothing, by_bank: 1000, likely: [1000, 31000] } })
  })

  it('asks nothing where the bank has paid all that the runs were to bring them to, or there was nothing to pay', () => {
    const covered: Array<[EarlierPayRow[], number]> = [
      [[lowered, paidBy('executed', anna)], 30000],
      [[anna, paidBy('accepted', anna)], 30000],
      [[paidBy('executed', raised, { amount: 1000 }), paidBy('accepted', anna)], 31000],
      // Paid twice: what the bank has paid, not what the runs were to pay.
      [[paidBy('executed', raised), paidBy('executed', anna)], 61000],
      [[row('anna', 0, 'Anna Andersson')], 0],
      [[row('anna', -50, 'Anna Andersson')], 0],
    ]
    for (const [runs, amount] of covered) expect(paidTo(...runs)).toEqual({ amount, name: 'Anna Andersson', asked: null })
  })

  it('takes a person\'s word of a pay without a bank payment, until a payment that was still on its way ends too', () => {
    const at = '2026-10-24T08:00:00Z'
    const word = (amount: number, ...runs: EarlierPayRow[]) => paidBeforeFromChain(runs.map((run) => [run]), new Map([['anna', { amount, at }]])).byEmployee.get('anna')
    for (const amount of [0, 12000.5, 30000, 45000]) expect(word(amount, anna)).toMatchObject({ amount, asked: { ended: [], said: { amount, at } } })
    const onItsWay = (status: PaymentOrderStatus) => paidBy(status, raised, { amount: 1000 })
    expect(word(31000, onItsWay('accepted'), anna)).toMatchObject({ amount: 31000, asked: { said: { amount: 31000 } } })
    expect(word(31000, onItsWay('rejected'), anna)).toMatchObject({ amount: 0, asked: { said: null, ended: [{ amount: 1000 }] } })
  })

  it('counts a payment the bank made or still may make, and names the ones it has not made yet', () => {
    expect(paidBeforeFromChain([[paidBy('executed', anna)]]).open).toEqual([])
    expect(paidTo(paidBy('executed', anna))).toEqual({ amount: 30000, name: 'Anna Andersson', asked: null })
    for (const status of ['draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'] as const) {
      const paid = paidBeforeFromChain([[paidBy(status, anna)]])
      expect(paid.byEmployee.get('anna')).toMatchObject({ amount: 30000, asked: null })
      expect(paid.open).toEqual([{ payment_order_id: `${status}-anna-30000`, salary_run_id: 'run-0', employee_id: 'anna', name: 'Anna Andersson', amount: 30000, answer_lost: false }])
    }
    // The bank never answered whether it has this one: counted, and told apart.
    expect(paidBeforeFromChain([[paidBy('submitted', anna, { answer_lost: true })]]).open).toMatchObject([{ amount: 30000, answer_lost: true }])
  })

  it('takes a person\'s word once a payment was refused, failed or cancelled, and counts nothing until it is given', () => {
    for (const status of ['rejected', 'failed', 'cancelled'] as const) {
      expect(paidTo(paidBy(status, anna))).toEqual({
        amount: 0,
        name: 'Anna Andersson',
        asked: {
          ended: [{ payment_order_id: `${status}-anna-30000`, salary_run_id: 'run-0', employee_id: 'anna', name: 'Anna Andersson', amount: 30000, answered_at: null }],
          by_bank: 0,
          likely: [0, 30000],
          salary: 30000,
          said: null,
          files: [],
        },
      })
      for (const said of [0, 12000.5, 30000, 45000]) {
        expect(paidTo(paidBy(status, anna, { said }))).toMatchObject({ amount: said, asked: { said: { amount: said }, ended: [{ answered_at: '2026-10-24T08:00:00Z' }] } })
      }
    }
  })

  it('counts the bank\'s other payments until somebody has said, and offers what the runs make likely', () => {
    const cases: Array<[EarlierPayRow[], { by_bank: number; likely: number[] }]> = [
      // The correction paid the difference through the bank, and then the bank refused the first salary.
      [[paidBy('executed', raised, { amount: 1000 }), paidBy('rejected', anna)], { by_bank: 1000, likely: [1000, 31000] }],
      // It paid all of it, as nobody had got anything.
      [[paidBy('accepted', raised), paidBy('rejected', anna)], { by_bank: 31000, likely: [31000] }],
      // It was the correction's payment of the difference that the bank refused.
      [[paidBy('rejected', raised, { amount: 1000 }), paidBy('executed', anna)], { by_bank: 30000, likely: [30000, 31000] }],
      [[paidBy('rejected', raised, { amount: 1000 }), anna], { by_bank: 0, likely: [0, 30000, 31000] }],
      // The correction has no payment on record: by hand it paid what was left, or nothing, after the first came by hand, or not.
      [[raised, paidBy('rejected', anna)], { by_bank: 0, likely: [0, 30000, 31000] }],
      [[lowered, paidBy('rejected', anna)], { by_bank: 0, likely: [0, 28000, 30000] }],
      [[paidBy('rejected', raised), paidBy('cancelled', anna)], { by_bank: 0, likely: [0, 30000, 31000] }],
      [[paidBy('rejected', raised, { amount: 1000 }), paidBy('cancelled', anna)], { by_bank: 0, likely: [0, 30000, 31000] }],
      // The first came by hand, in part. The bank refused the rest on the correction, and has paid it on the one after.
      [[paidBy('rejected', raised, { amount: 18500 }), paidBy('cancelled', anna)], { by_bank: 0, likely: [0, 12500, 30000, 31000] }],
      [[paidBy('executed', raised, { amount: 18500 }), paidBy('rejected', raised, { amount: 18500 }), paidBy('cancelled', anna)], { by_bank: 18500, likely: [18500, 31000] }],
      [[paidBy('executed', raised, { amount: 500 }), paidBy('rejected', raised, { amount: 18500 }), paidBy('executed', anna, { amount: 12500 })], { by_bank: 13000, likely: [13000, 31000] }],
    ]
    for (const [runs, expected] of cases) {
      expect(paidTo(...runs)).toMatchObject({ amount: expected.by_bank, asked: { ...expected, said: null } })
    }
  })

  it('names their earlier salary only while it is one amount: a correction that changed it leaves two', () => {
    const salaryOf = (...runs: EarlierPayRow[]) => paidTo(...runs).asked!.salary
    expect(salaryOf(paidBy('rejected', anna))).toBe(30000)
    expect(salaryOf(anna, paidBy('rejected', anna))).toBe(30000)
    for (const changed of [raised, lowered]) {
      expect(salaryOf(changed, paidBy('rejected', anna))).toBeNull()
      expect(salaryOf(anna, changed, paidBy('rejected', anna))).toBeNull()
    }
  })

  it('tells each payment file that may have paid them: one of a run without a bank payment to them, or made since it', () => {
    const filesOf = (...runs: EarlierPayRow[]) => paidTo(...runs).asked!.files
    const [before, since] = ['2026-10-22T07:00:00+00:00', '2026-10-22T09:00:00+00:00']
    const refused = paidBy('rejected', anna)
    expect(filesOf({ ...refused, file_made_at: since })).toEqual([since])
    expect(filesOf({ ...refused, file_made_at: before })).toEqual([])
    expect(filesOf({ ...raised, file_made_at: before }, { ...refused, file_made_at: since })).toEqual([before, since])
    expect(filesOf({ ...paidBy('rejected', raised, { amount: 1000 }), file_made_at: before }, { ...anna, file_made_at: before })).toEqual([before])
    // What the bank paid, or still may, is counted by itself.
    for (const status of ['executed', 'accepted'] as const) expect(filesOf({ ...paidBy(status, raised), file_made_at: since }, refused)).toEqual([])
  })

  it('asks again when a payment has ended since the answer, and when two answers differ', () => {
    const notSaid = paidTo(paidBy('rejected', raised), paidBy('rejected', anna, { said: 1000 }))
    expect(notSaid).toMatchObject({ amount: 0, asked: { said: null } })
    expect(notSaid.asked?.ended.map((pay) => pay.amount)).toEqual([31000, 30000])
    expect(paidTo(paidBy('rejected', raised, { said: 500 }), paidBy('rejected', anna, { said: 1000 })).asked?.said).toBeNull()
    const later = paidBy('rejected', raised, { said: 1000 })
    later.payment!.said!.at = '2026-10-25T08:00:00Z'
    for (const runs of [[later, paidBy('rejected', anna, { said: 1000 })], [paidBy('rejected', anna, { said: 1000 }), later]]) {
      expect(paidTo(...runs)).toMatchObject({ amount: 1000, asked: { said: { amount: 1000, at: '2026-10-25T08:00:00Z' } } })
    }
  })
})

describe('earlierPayUnknown', () => {
  const anna = row('anna', 30000, 'Anna Andersson')
  const bertil = row('bertil', 20000, 'Bertil Berg')

  it('names by name each employee whose earlier pay the bank has not made and nobody has answered for', () => {
    for (const paid of [chainOf([paidBy('failed', bertil), paidBy('rejected', anna)], [paidBy('cancelled', anna)]), chainOf([bertil, anna])]) {
      expect(earlierPayUnknown([bertil, anna], paid)).toEqual([
        { employee_id: 'anna', name: 'Anna Andersson' },
        { employee_id: 'bertil', name: 'Bertil Berg' },
      ])
    }
  })

  it('names nobody once it is answered, nor an employee the correction has nothing to pay whatever the answer', () => {
    const paid = chainOf([paidBy('rejected', anna, { said: 0 }), paidBy('rejected', bertil)])
    expect(earlierPayUnknown([anna], paid)).toEqual([])
    expect(earlierPayUnknown([row('bertil', 0)], paid)).toEqual([])
    // The bank has paid Bertil 20 000 already, and the correction is back at that.
    const back = chainOf([paidBy('rejected', row('bertil', 21000), { amount: 1000 })], [paidBy('executed', bertil)])
    expect(earlierPayUnknown([bertil], back)).toEqual([])
    expect(earlierPayUnknown([row('bertil', 20000.01)], back)).toHaveLength(1)
    expect(earlierPayUnknown([anna, bertil], null)).toEqual([])
  })
})

describe('overpaidEmployees', () => {
  it('is empty for an ordinary run', () => {
    expect(overpaidEmployees([row('anna', -10)], null)).toEqual([])
  })

  it('names an employee whose corrected net is lower and one removed from the correction, by name', () => {
    const paid = chainOf([paidBy('executed', row('anna', 28291, 'Anna Andersson')), paidBy('executed', row('bertil', 28000, 'Bertil Berg')), row('cecilia', 0, 'Cecilia Ceder')])
    const onCorrection = [row('anna', 27000.25, 'Anna Andersson'), row('david', 100, 'David Dahl')]
    expect(overpaidEmployees(onCorrection, paid)).toEqual([
      { employee_id: 'anna', name: 'Anna Andersson', amount: 1290.75 },
      // Removed: everything paid before was too much. Cecilia was paid nothing.
      { employee_id: 'bertil', name: 'Bertil Berg', amount: 28000 },
    ])
  })

  it('names nobody for a salary that may never have come, but what the bank did pay and what somebody has said', () => {
    const [anna, bertil] = [row('anna', 28291, 'Anna Andersson'), row('bertil', 28000, 'Bertil Berg')]
    const lowered = [row('anna', 27000, 'Anna Andersson')]
    expect(overpaidEmployees(lowered, chainOf([anna, bertil]))).toEqual([])
    expect(overpaidEmployees(lowered, chainOf([paidBy('rejected', anna), paidBy('rejected', bertil)]))).toEqual([])
    expect(overpaidEmployees(lowered, chainOf([paidBy('rejected', anna, { said: 0 }), paidBy('rejected', bertil, { said: 0 })]))).toEqual([])
    expect(overpaidEmployees(lowered, chainOf([paidBy('rejected', anna, { said: 28291 })], [paidBy('executed', bertil)]))).toEqual([
      { employee_id: 'anna', name: 'Anna Andersson', amount: 1291 },
      { employee_id: 'bertil', name: 'Bertil Berg', amount: 28000 },
    ])
    expect(overpaidEmployees([], chainOf([paidBy('rejected', bertil, { amount: 1000 })], [paidBy('executed', bertil, { amount: 27000 })]))).toEqual([
      { employee_id: 'bertil', name: 'Bertil Berg', amount: 27000 },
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
    expect(Object.fromEntries(result.paidBefore!.byEmployee)).toMatchObject({
      anna: { amount: 0, name: 'Anna Andersson', asked: { likely: [0, 30000, 31000] } },
      bertil: { amount: 0, name: 'Bertil Berg', asked: { likely: [0, 21000] } },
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
  const books = (orders: Array<Record<string, unknown>>, events: Array<Record<string, unknown>> = [], run: Record<string, unknown> = {}) =>
    createRowsMockSupabase({
      salary_runs: [
        { id: 'run-0', company_id: COMPANY, corrects_run_id: null, payment_file_generated_at: null, ...run },
        { id: 'run-c1', company_id: COMPANY, corrects_run_id: 'run-0', payment_file_generated_at: null },
      ],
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
  const said = (id: string, payment_order_id: string, amount: number, occurred_at: string, overrides: Record<string, unknown> = {}) => ({
    id, company_id: COMPANY, payment_order_id, event_type: 'earlier_pay_answered', occurred_at, detail: { salary_run_id: 'run-c1', amount }, ...overrides,
  })
  const paidBeforeOf = async (db: ReturnType<typeof books>, correction = { id: 'run-c1', corrects_run_id: 'run-0' }) => {
    const result = await loadCorrectionPaidBefore(db.supabase as never, COMPANY, correction)
    if (!result.ok) throw result.error
    return result.paidBefore!
  }
  const endedOf = async (...args: Parameters<typeof books>) =>
    (await paidBeforeOf(books(...args))).byEmployee.get('anna')!.asked?.ended.map((pay) => pay.payment_order_id) ?? []

  it('lets the payment that paid a salary, or still may, speak for it, else the newest that ended', async () => {
    const refused = order('o1', 'rejected', '2026-10-22T08:00:00Z')
    const again = (status: PaymentOrderStatus) => order('o2', status, '2026-10-23T08:00:00Z')

    expect(await endedOf([refused, again('executed')])).toEqual([])
    expect((await paidBeforeOf(books([refused, again('accepted')]))).open.map((pay) => pay.payment_order_id)).toEqual(['o2'])
    expect(await endedOf([refused, again('cancelled')])).toEqual(['o2'])
    // Made after the one that stands: an older, open payment still speaks.
    expect((await paidBeforeOf(books([order('o1', 'accepted', '2026-10-22T08:00:00Z'), again('cancelled')]))).open.map((pay) => pay.payment_order_id)).toEqual(['o1'])
    // Another employee's, another company's and another purpose's payments say nothing.
    const others = [
      order('o3', 'rejected', '2026-10-22T08:00:00Z', { employee_id: 'bertil' }),
      order('o4', 'rejected', '2026-10-22T08:00:00Z', { company_id: 'company-2' }),
      order('o5', 'rejected', '2026-10-22T08:00:00Z', { purpose: 'expense_payout' }),
    ]
    expect(await endedOf(others)).toEqual([])
  })

  it('asks about a refused payment whatever payment file was made since, and tells the file: nobody knows whether the bank got it', async () => {
    const refused = [order('o1', 'rejected', '2026-10-22T08:00:00Z')]
    const askedWith = async (payment_file_generated_at: string) => (await paidBeforeOf(books(refused, [], { payment_file_generated_at }))).byEmployee.get('anna')
    expect(await askedWith('2026-10-22T09:00:00+00:00')).toMatchObject({ amount: 0, asked: { ended: [{ payment_order_id: 'o1' }], files: ['2026-10-22T09:00:00+00:00'] } })
    expect(await askedWith('2026-10-22T07:00:00+00:00')).toMatchObject({ amount: 0, asked: { ended: [{ payment_order_id: 'o1' }], files: [] } })
    // A live payment speaks whatever file there is.
    const live = [order('o1', 'accepted', '2026-10-22T08:00:00Z')]
    expect((await paidBeforeOf(books(live, [], { payment_file_generated_at: '2026-10-22T09:00:00+00:00' }))).open).toHaveLength(1)
  })

  it('tells a payment whose answer the bank never gave from one on its way', async () => {
    const [lost] = (await paidBeforeOf(books([order('o1', 'submitted', '2026-10-22T08:00:00Z', { outcome_unknown_at: '2026-10-22T08:01:00Z' })]))).open
    expect(lost).toEqual({ payment_order_id: 'o1', salary_run_id: 'run-0', employee_id: 'anna', name: 'Anna Andersson', amount: 30000, answer_lost: true })
  })

  it('reads the newest answer given on the correction itself', async () => {
    const refused = [order('o1', 'rejected', '2026-10-22T08:00:00Z')]
    const answerOn = async (events: Array<Record<string, unknown>>, correction?: { id: string; corrects_run_id: string }) =>
      (await paidBeforeOf(books(refused, events), correction)).byEmployee.get('anna')!.asked!.said
    const first = said('e1', 'o1', 0, '2026-10-24T08:00:00Z')

    expect(await answerOn([])).toBeNull()
    expect(await answerOn([first])).toEqual({ amount: 0, at: '2026-10-24T08:00:00Z' })
    expect(await answerOn([first, said('e2', 'o1', 12500.5, '2026-10-25T08:00:00Z')])).toEqual({ amount: 12500.5, at: '2026-10-25T08:00:00Z' })
    // The correction of the correction asks anew: money may have come since, by hand.
    expect(await answerOn([first], { id: 'run-c2', corrects_run_id: 'run-c1' })).toBeNull()
    // Any other event of the payment is no answer, nor is another company's.
    expect(await answerOn([said('e1', 'o1', 0, '2026-10-24T08:00:00Z', { event_type: 'status_changed' })])).toBeNull()
    expect(await answerOn([said('e1', 'o1', 0, '2026-10-24T08:00:00Z', { company_id: 'company-2' })])).toBeNull()
  })

  it('reads the newest answer about an employee without a bank payment, given on the correction itself', async () => {
    const saidOf = (id: string, amount: number, occurred_at: string, { salary_run_id = 'run-c1', employee_id = 'anna', ...overrides }: Record<string, unknown> = {}) =>
      said(id, null as never, amount, occurred_at, { detail: { salary_run_id, employee_id, amount }, 'detail->>salary_run_id': salary_run_id, ...overrides })
    const answerOn = async (events: Array<Record<string, unknown>>, orders: Array<Record<string, unknown>> = []) => (await paidBeforeOf(books(orders, events))).byEmployee.get('anna')!.asked!.said
    const first = saidOf('e1', 0, '2026-10-24T08:00:00Z')

    expect(await answerOn([])).toBeNull()
    expect(await answerOn([first])).toEqual({ amount: 0, at: '2026-10-24T08:00:00Z' })
    expect(await answerOn([first, saidOf('e2', 12500.5, '2026-10-25T08:00:00Z')])).toEqual({ amount: 12500.5, at: '2026-10-25T08:00:00Z' })
    // Given on another correction, of a colleague or in another company, or no answer at all.
    for (const other of [{ salary_run_id: 'run-c2' }, { employee_id: 'bertil' }, { company_id: 'company-2' }, { event_type: 'status_changed' }]) {
      expect(await answerOn([saidOf('e1', 0, '2026-10-24T08:00:00Z', other)])).toBeNull()
    }
    // A payment has ended since.
    expect(await answerOn([first], [order('o1', 'rejected', '2026-10-22T08:00:00Z')])).toBeNull()
  })

  it('refuses rather than guesses when the payments or the answers cannot be read', async () => {
    for (const orders of [[], [order('o1', 'rejected', '2026-10-22T08:00:00Z')]]) {
      for (const table of ['payment_orders', 'payment_order_events']) {
        const db = books(orders)
        db.setTable(table, { data: null, error: { message: 'timeout', code: '57014' } })
        expect((await loadCorrectionPaidBefore(db.supabase as never, COMPANY, { id: 'run-c1', corrects_run_id: 'run-0' })).ok).toBe(false)
      }
    }
  })
})
