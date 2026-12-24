import { describe, expect, it } from 'vitest'
import type { PaymentOrder } from '@/components/payments/payments-client'
import { hasPaymentToMakeAgain } from '../SalaryBankPaymentSection'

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
