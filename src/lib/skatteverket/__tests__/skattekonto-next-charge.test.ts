import { describe, expect, it } from 'vitest'
import { nextSkattekontoCharge } from '../skattekonto-next-charge'

const TODAY = '2026-12-17'
const row = (due: string, amount: number | string, transaktionsdatum = due) => ({
  transaktionsdatum,
  forfallodatum: due,
  belopp_skatteverket: amount,
})

describe('nextSkattekontoCharge', () => {
  it('sums the first day Skatteverket draws, from today on', () => {
    const rows = [row('2027-01-18', -500), row('2026-12-28', '-12000.10'), row('2026-12-28', -3000.2), row('2026-12-16', -900)]
    expect(nextSkattekontoCharge(rows, TODAY)).toEqual({ due: '2026-12-28', amount: 15000.3, count: 2 })
    expect(nextSkattekontoCharge([row(TODAY, -900)], TODAY)).toEqual({ due: TODAY, amount: 900, count: 1 })
  })

  it('takes the transaction day of a row without a due day', () => {
    expect(nextSkattekontoCharge([{ transaktionsdatum: '2026-12-28', forfallodatum: null, belopp_skatteverket: -900 }], TODAY)).toEqual({
      due: '2026-12-28',
      amount: 900,
      count: 1,
    })
  })

  it('never reads money back as a charge: the next day that draws money is the next charge', () => {
    expect(nextSkattekontoCharge([row('2026-12-28', 30000)], TODAY)).toBeNull()
    expect(nextSkattekontoCharge([row('2026-12-28', 30000), row('2027-01-18', -500)], TODAY)).toMatchObject({ due: '2027-01-18', amount: 500 })
    // The same day draws and gives back: what is left decides.
    expect(nextSkattekontoCharge([row('2026-12-28', 400), row('2026-12-28', -1000)], TODAY)).toEqual({ due: '2026-12-28', amount: 600, count: 2 })
    expect(nextSkattekontoCharge([row('2026-12-28', 1000), row('2026-12-28', -1000)], TODAY)).toBeNull()
  })

  it('is null when nothing is coming', () => {
    expect(nextSkattekontoCharge([], TODAY)).toBeNull()
    expect(nextSkattekontoCharge([row('2026-12-16', -900)], TODAY)).toBeNull()
  })
})
