import { describe, expect, it } from 'vitest'
import { passedBankIdLimit } from '../bankid-limit'
import { order } from './fixtures'

const from = (bic: string, currency = 'SEK') => ({ debtor_snapshot: { ...order('any').debtor_snapshot!, bic, currency } })
const SEB = from('ESSESESS')

describe('passedBankIdLimit', () => {
  it('is the most SEB takes with a BankID in our screen, once the payments together are more', () => {
    expect(passedBankIdLimit([order('o1', { ...SEB, amount: 3_000_000.01 })])).toBe(3_000_000)
    expect(passedBankIdLimit([order('o1', { ...SEB, amount: 1_500_000 }), order('o2', { ...SEB, amount: 1_500_000.01 })])).toBe(3_000_000)
    // As the database answers a numeric.
    expect(passedBankIdLimit([order('o1', { ...SEB, amount: '3000000.01' as unknown as number })])).toBe(3_000_000)
  })

  it('knows the bank also by a BIC that names the office', () => {
    expect(passedBankIdLimit([order('o1', { ...from('ESSESESSXXX'), amount: 3_000_000.01 })])).toBe(3_000_000)
  })

  it.each([
    ['the payments are no more than that', [order('o1', { ...SEB, amount: 1_500_000 }), order('o2', { ...SEB, amount: 1_500_000 })]],
    ['the bank has no such limit', [order('o1', { ...from('NDEASESS'), amount: 9_000_000 })]],
    ['they are not in kronor', [order('o1', { ...from('ESSESESS', 'EUR'), amount: 9_000_000, currency: 'EUR' })]],
    ['there are none', []],
  ])('is null when %s', (_, orders) => {
    expect(passedBankIdLimit(orders)).toBeNull()
  })

  it('counts a payment abroad by the kronor that leave the account', () => {
    const abroad = { ...SEB, amount: 280_000, currency: 'EUR' }
    expect(passedBankIdLimit([order('o1', { ...abroad, fx_total_amount: 3_100_000 })])).toBe(3_000_000)
    expect(passedBankIdLimit([order('o1', { ...abroad, fx_total_amount: 2_900_000 })])).toBeNull()
  })
})
