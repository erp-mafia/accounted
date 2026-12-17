import { describe, expect, it } from 'vitest'
import { isSkattekontoChargeNear, skattekontoDebtLeft, skattekontoDebtWindow, standingSkattekontoDebt } from '../skattekonto-debt'

const at = (iso: string) => Date.parse(`${iso}T05:00:00Z`)
const row = (transaktionsdatum: string, belopp_skatteverket: number | string) => ({ transaktionsdatum, belopp_skatteverket })

describe('skattekontoDebtWindow', () => {
  it('reads the rows booked since three banking days before the saldo was fetched', () => {
    // Thursday 17 December: a charge drawn on Monday the 14th is in the first closing day.
    expect(skattekontoDebtWindow(-3943, at('2026-12-17'), '2026-12-17')).toEqual({ after: '2026-12-14', through: '2026-12-17' })
  })

  it('counts banking days: a weekend and the Christmas holidays add none', () => {
    expect(skattekontoDebtWindow(-3943, at('2026-12-19'), '2026-12-19')).toEqual({ after: '2026-12-15', through: '2026-12-19' })
    expect(skattekontoDebtWindow(-3943, at('2026-12-28'), '2026-12-28')).toEqual({ after: '2026-12-21', through: '2026-12-28' })
  })

  it('counts from the day the saldo was fetched, not from today: nobody saw what was paid in since', () => {
    expect(skattekontoDebtWindow(-3943, at('2026-12-14'), '2026-12-17')).toEqual({ after: '2026-12-09', through: '2026-12-14' })
  })

  it('asks for nothing by a saldo above the floor, of unknown age, or more than three days old', () => {
    const today = '2026-12-17'
    expect(skattekontoDebtWindow(0, at(today), today)).toBeNull()
    expect(skattekontoDebtWindow(-99.99, at(today), today)).toBeNull()
    expect(skattekontoDebtWindow(-100, at(today), today)).not.toBeNull()
    expect(skattekontoDebtWindow(-3943, null, today)).toBeNull()
    expect(skattekontoDebtWindow(-3943, at('2026-12-14'), today)).not.toBeNull()
    expect(skattekontoDebtWindow(-3943, at('2026-12-13'), today)).toBeNull()
  })
})

describe('standingSkattekontoDebt', () => {
  it('is the whole debt when nothing was booked since', () => {
    expect(standingSkattekontoDebt(-3943, [])).toBe(3943)
  })

  it('is nothing the first days after a draw: the payment may be on its way', () => {
    expect(standingSkattekontoDebt(-3943, [row('2026-12-15', -3943)])).toBe(0)
  })

  it('leaves a charge drawn these days out of an older debt', () => {
    expect(standingSkattekontoDebt(-15000, [row('2026-12-16', '-10000.00')])).toBe(5000)
  })

  it('follows a payment in, and the sum of a day whatever order its rows come in', () => {
    expect(standingSkattekontoDebt(-1000, [row('2026-12-16', 2943)])).toBe(1000)
    // Drawn, paid in and drawn again on one day: the day closed where the saldo says.
    expect(standingSkattekontoDebt(-500, [row('2026-12-16', -800), row('2026-12-16', 900), row('2026-12-16', -100)])).toBe(500)
  })

  it('is nothing when the account stood above zero any day since', () => {
    expect(standingSkattekontoDebt(-3000, [row('2026-12-15', 5000), row('2026-12-16', -6000)])).toBe(0)
  })

  it('is nothing below the floor on any day since', () => {
    expect(standingSkattekontoDebt(-100, [])).toBe(100)
    expect(standingSkattekontoDebt(-5000, [row('2026-12-16', -4901)])).toBe(0)
  })
})

describe('skattekontoDebtLeft', () => {
  const JANUARY = { due: '2027-01-12', amount: 40000 } // a Tuesday: its own payment goes out on Monday the 11th
  const FEBRUARY = { due: '2027-02-12', amount: 5000 }
  /** What payments that go out on their days cover. */
  const paying = (...payments: Array<[day: string, amount: number]>) => (by: string | null) =>
    payments.filter(([day]) => by === null || day <= by).reduce((sum, [, amount]) => sum + amount, 0)
  const left = (draws: Array<{ due: string; amount: number }>, covered: (by: string | null) => number, standing = 3943, balance = -3943) =>
    skattekontoDebtLeft({ standing, balance, draws, covered })

  it('is the whole debt when nothing is on its way, whatever is coming', () => {
    expect(left([], paying())).toBe(3943)
    expect(left([JANUARY, FEBRUARY], paying())).toBe(3943)
  })

  it('is nothing once a payment goes out before the next charge\'s own, whatever it was made for', () => {
    expect(left([], paying(['2027-03-01', 3943]))).toBe(0)
    expect(left([JANUARY], paying(['2027-01-08', 3943]))).toBe(0)
    expect(left([JANUARY], paying(['2026-12-30', 40000]))).toBe(0)
  })

  it('is not paid by the charge\'s own payment', () => {
    expect(left([JANUARY], paying(['2027-01-11', 40000]))).toBe(3943)
    expect(left([JANUARY, FEBRUARY], paying(['2027-01-11', 40000], ['2027-02-11', 5000]))).toBe(3943)
  })

  it('is nothing when a payment for a coming charge takes the debt with it', () => {
    expect(left([JANUARY], paying(['2027-01-11', 43943]))).toBe(0)
    // A later charge still unpaid asks for itself, not for this debt again.
    expect(left([JANUARY, FEBRUARY], paying(['2027-01-11', 43943]))).toBe(0)
    // The same when a nearer charge was listed after the payment was signed.
    expect(left([{ due: '2026-12-28', amount: 1463 }, JANUARY], paying(['2027-01-11', 43943]))).toBe(1463)
    expect(left([{ due: '2026-12-28', amount: 1463 }, JANUARY], paying(['2027-01-11', 45406]))).toBe(0)
  })

  it('is nothing when the payment goes out after the last draw known: it is signed all the same', () => {
    expect(left([JANUARY], paying(['2027-01-11', 40000], ['2027-01-20', 3943]))).toBe(0)
  })

  it('counts money a coming day puts in, and a newer charge that has not stood yet', () => {
    expect(left([{ due: '2026-12-28', amount: -3000 }], paying())).toBe(943)
    // Such a day has no payment of its own: the charge after it is the next one.
    expect(left([{ due: '2026-12-28', amount: -3000 }, JANUARY], paying(['2027-01-05', 3943]))).toBe(0)
    expect(left([], paying(['2026-12-18', 5000]), 5000, -15000)).toBe(0)
  })

  it('is nothing under the floor', () => {
    expect(left([], paying(['2026-12-18', 3843]))).toBe(100)
    expect(left([], paying(['2026-12-18', 3843.01]))).toBe(0)
  })
})

describe('isSkattekontoChargeNear', () => {
  it('is near within three banking days of the draw', () => {
    expect(isSkattekontoChargeNear('2027-01-12', '2027-01-06')).toBe(false)
    expect(isSkattekontoChargeNear('2027-01-12', '2027-01-07')).toBe(true)
    expect(isSkattekontoChargeNear('2027-01-12', '2027-01-12')).toBe(true)
  })
})
