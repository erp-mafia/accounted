import { describe, expect, it } from 'vitest'
import type { PaymentOrder } from '@/components/payments/payments-client'
import { hasPaymentToMakeAgain, salariesNotPaidOut } from '../SalaryBankPaymentSection'

const order = (employee_id: string, status: string) => ({ id: `${employee_id}-${status}`, employee_id, status }) as PaymentOrder
/** The run's payments as the page holds them: `live` are the ones on their way or paid, `earlierToPay` who is still to get an earlier salary and `earlierSettled` who has got it. */
const of = (orders: PaymentOrder[] | null, live: PaymentOrder[] = [], earlierToPay: string[] = [], earlierSettled: string[] = []) =>
  hasPaymentToMakeAgain({ orders, live, earlierToPay, earlierSettled })

describe('hasPaymentToMakeAgain', () => {
  it('says so while an employee has only payments that paid nothing', () => {
    for (const status of ['rejected', 'failed', 'cancelled']) expect(of([order('anna', status)])).toBe(true)
    const bertil = order('bertil', 'executed')
    expect(of([order('anna', 'rejected'), bertil], [bertil])).toBe(true)
  })

  it('does not once a new payment of the same employee is on its way, nor before the payments are read', () => {
    const again = order('anna', 'approved')
    expect(of([order('anna', 'rejected'), again], [again])).toBe(false)
    expect(of([again], [again])).toBe(false)
    expect(of([])).toBe(false)
    expect(of(null)).toBe(false)
  })

  it('says so for a salary that never came on the run this one corrects, until it has a payment here', () => {
    const [anna, bertil] = [order('anna', 'approved'), order('bertil', 'executed')]
    expect(of([bertil], [bertil], ['anna'])).toBe(true)
    expect(of([bertil, anna], [bertil, anna], ['anna'])).toBe(false)
  })

  it('does not for one a person has said has got all of it, whatever became of a payment here', () => {
    const [anna, bertil] = [order('anna', 'rejected'), order('bertil', 'cancelled')]
    expect(of([anna], [], [], ['anna'])).toBe(false)
    expect(of([anna, bertil], [], [], ['anna'])).toBe(true)
  })
})

describe('salariesNotPaidOut', () => {
  const notPaidOut = (employee_id: string, status: string) => ({ ...order(employee_id, status), not_paid_out: true, signing_stopped: status === 'submitted' }) as PaymentOrder
  const onRun = (employee_id: string, net_salary: number, tax_withheld_override: number | null = null) => ({ employee_id, net_salary, tax_withheld: 9000, tax_withheld_override })
  const ids = (orders: PaymentOrder[] | null, employees = [onRun('anna', 28000), onRun('bertil', 30000)], earlierSettled: string[] = []) => {
    const { unpaid, stopped } = salariesNotPaidOut({ orders, earlierSettled }, employees)
    return { unpaid: unpaid.map((o) => o.id), stopped: stopped.map((o) => o.id) }
  }

  it('tells those to pay again from those to cancel first, and leaves the payments nothing is asked for', () => {
    expect(ids([notPaidOut('anna', 'rejected'), notPaidOut('bertil', 'submitted'), order('anna', 'failed'), order('bertil', 'executed')])).toEqual({
      unpaid: ['anna-rejected'],
      stopped: ['bertil-submitted'],
    })
    expect(ids(null)).toEqual({ unpaid: [], stopped: [] })
  })

  it('leaves out a refused salary the run does not owe any more: its employee is off the run, has nothing to get or has got it all', () => {
    const refused = [notPaidOut('anna', 'rejected')]
    expect(ids(refused, [onRun('bertil', 30000)]).unpaid).toEqual([])
    expect(ids(refused, [onRun('anna', 0)]).unpaid).toEqual([])
    // The tax set by hand takes all of it, or leaves something of a net that was nothing.
    expect(ids(refused, [onRun('anna', 5000, 14000)]).unpaid).toEqual([])
    expect(ids(refused, [onRun('anna', 0, 4000)]).unpaid).toEqual(['anna-rejected'])
    expect(ids(refused, undefined, ['anna']).unpaid).toEqual([])
  })

  it('keeps one the bank holds unsigned whatever the run owes: it has to be cancelled', () => {
    expect(ids([notPaidOut('anna', 'submitted')], [], ['anna']).stopped).toEqual(['anna-submitted'])
  })

  it('says nothing yet of one the bank refused while the list was read: its row still reads as on its way', () => {
    expect(ids([notPaidOut('anna', 'accepted')])).toEqual({ unpaid: [], stopped: [] })
  })
})
