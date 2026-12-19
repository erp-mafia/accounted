/**
 * The "who received" step of Kapital och utdelning: the payment day it starts
 * from, which decides the KU31 year, whether it asks if that KU31 was filed,
 * and the request it sends.
 */
import { describe, expect, it } from 'vitest'
import { ledgerBody, ledgerDueYear, ledgerFormPaymentDay } from '../CapitalEvents'

const TODAY = '2026-12-19'
const PAYOUT = '11111111-1111-4111-8111-111111111111'
const ANNA = '44444444-4444-4444-8444-444444444444'

const payouts = [
  { journal_entry_id: PAYOUT, voucher: 'A12', entry_date: '2026-03-10', description: 'Utdelning', amount: 100_000, account: '2898', suggestion: { as_of: '2026-03-10', rows: [] } },
]
const step = (form: Record<string, string> = {}, rows: Array<Record<string, string>> = [{ party: ANNA, name: '', amount: '100 000' }]) => ({
  payouts,
  form: { year: '2026', payout: PAYOUT, decided_on: '', paid_on: '', decided_by: 'arsstamma', ku31_filed: '', ...form },
  rows,
})

describe('the payment day the step starts from', () => {
  it.each<{ typed: Record<string, string>; day: string; because: string }>([
    { typed: {}, day: '2026-03-10', because: "nothing typed: the payout's own day" },
    { typed: { decided_on: '2024-05-20' }, day: '2024-05-20', because: 'the decision day, when the dividend could be drawn' },
    { typed: { decided_on: '2024-05-20', paid_on: '2025-01-15' }, day: '2025-01-15', because: 'the later day the stämma decided' },
    { typed: { decided_on: '2026-06-10' }, day: '2026-03-10', because: 'a decision day after the payout, so the server refuses it' },
    { typed: { decided_on: '2024-05-20', payout: '' }, day: '2024-05-20', because: 'no payout chosen yet' },
  ])('$because', ({ typed, day }) => {
    const { form } = step(typed)
    expect(ledgerFormPaymentDay(form, payouts)).toBe(day)
    expect(ledgerBody(step(typed), TODAY)).toMatchObject({ paid_on: day })
  })
})

describe('the request', () => {
  it('sends the decision day as the payment day, not the day the money left', () => {
    expect(ledgerBody(step({ decided_on: '2024-05-20' }), TODAY)).toEqual({
      decided_on: '2024-05-20',
      decided_by: 'arsstamma',
      paid_on: '2024-05-20',
      payout_entry_id: PAYOUT,
      recipients: [{ party_id: ANNA, amount: 100_000 }],
      ku31_already_filed: false,
    })
  })

  it('names a new recipient, and leaves the days out until a payout gives one', () => {
    const body = ledgerBody(step({ payout: '' }, [{ party: '__new', name: ' Bo Ek ', amount: '2 500,50' }]), TODAY)
    expect(body).toMatchObject({ payout_entry_id: '', recipients: [{ name: 'Bo Ek', kind: 'person', amount: 2500.5 }] })
    expect(body.paid_on).toBeUndefined()
    expect(body.decided_on).toBeUndefined()
  })
})

describe('whether KU31 was filed already', () => {
  it('is asked for a year whose KU31 was due: not for this year, nor for last year in January', () => {
    expect(ledgerDueYear(step({ decided_on: '2024-05-20' }), TODAY)).toBe(2024)
    expect(ledgerDueYear(step(), TODAY)).toBeNull()
    expect(ledgerDueYear(step({ decided_on: '2025-12-20' }), '2026-01-15')).toBeNull()
    expect(ledgerDueYear(step({ decided_on: '2025-12-20' }), '2026-02-02')).toBe(2025)
  })

  it('is answered for the year it was ticked for, and only then: a changed day asks again', () => {
    const filed = (form: Record<string, string>) => ledgerBody(step(form), TODAY).ku31_already_filed
    expect(filed({ decided_on: '2024-05-20', ku31_filed: '2024' })).toBe(true)
    expect(filed({ decided_on: '2024-05-20' })).toBe(false)
    expect(filed({ decided_on: '2023-05-20', ku31_filed: '2024' })).toBe(false)
    // Not asked: no answer, so nothing an earlier one closed is put back.
    expect(filed({ decided_on: '2026-03-01', ku31_filed: '2024' })).toBeNull()
  })
})
