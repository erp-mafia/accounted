import { describe, expect, it } from 'vitest'
import type { SalaryBankPaymentPreview } from '@/lib/salary/payment/pay-via-bank'
import { madeAsShown } from '../payments-client'

const payee = (employee_id: string, amount: number): SalaryBankPaymentPreview['payees'][number] => ({
  employee_id,
  name: employee_id,
  masked_account: '6000-***4567',
  amount,
  known_account: true,
  left_account_on: null,
})
const shown = [payee('anna', 1000), payee('bertil', 12345.67)]
const made = (anna: number | string, bertil: number | string) => [
  { employee_id: 'bertil', amount: bertil as number },
  { employee_id: 'anna', amount: anna as number },
]

describe('madeAsShown', () => {
  it('takes the payments prepared for the ones shown when each employee gets the amount shown', () => {
    expect(madeAsShown(shown, made(1000, 12345.67))).toBe(true)
    expect(madeAsShown(shown, made('1000.00', '12345.67'))).toBe(true)
  })

  it('tells when somebody gets another amount, although the sum is the same', () => {
    expect(madeAsShown(shown, made(1000, 12345.68))).toBe(false)
    expect(madeAsShown(shown, made(1001, 12344.67))).toBe(false)
  })

  it('tells when somebody shown gets nothing, or somebody else is paid', () => {
    expect(madeAsShown(shown, made(1000, 12345.67).slice(1))).toBe(false)
    expect(madeAsShown(shown, [...made(1000, 12345.67), { employee_id: 'cecilia', amount: 1 }])).toBe(false)
    expect(madeAsShown(shown, [made(1000, 12345.67)[1], { employee_id: 'cecilia', amount: 12345.67 }])).toBe(false)
    expect(madeAsShown(shown, [made(1000, 12345.67)[1], { employee_id: null, amount: 12345.67 }])).toBe(false)
  })
})
