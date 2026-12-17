/**
 * A debt standing on the skattekonto: when a saldo below zero is asked for,
 * and how much of it.
 *
 * The day Skatteverket draws a charge, its row leaves the upcoming list. A
 * charge nobody paid in for is from then on only a saldo below zero, and it
 * costs kostnadsränta every day until the money is there (SFL 65 kap. 2 §).
 *
 * It is not asked for the same day. A payment made in time reaches the saldo
 * one or two banking days after the draw, so a fresh dip is most often money
 * on its way, not a debt. What has stood for three banking days is one.
 *
 * Pure and client-safe. Who asks: listSkattekontoPaymentDue
 * (lib/worklist/categories.ts), for Hem, the skattekonto page and the payment.
 */
import { daysBetweenIso, todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { bankDayOnOrBeforeIso, previousBankDayIso } from '@/lib/payments/bank-days'
import type { SkattekontoDraw } from '@/lib/skatteverket/skattekonto-next-charge'

/** Banking days a saldo stands below zero before the money is asked for. */
const STANDING_BANK_DAYS = 3

/**
 * Days old a saldo may be and still ask for a debt. Days later the money may be
 * paid in, or another charge drawn, and nothing here knows: the next sync does.
 */
const SALDO_DAYS = 3

/** Kronor: less than this below zero is not worth a payment (the kostnadsränta on it is öre). */
const SKATTEKONTO_DEBT_FLOOR = 100

/** A row Skatteverket has booked on the skattekonto, of either sign. */
export interface SkattekontoMovement {
  transaktionsdatum: string
  belopp_skatteverket: number | string
}

/** The banking day `count` banking days before a day; a weekend counts from its last banking day. */
function bankDaysBefore(iso: string, count: number): string {
  let day = bankDayOnOrBeforeIso(iso)
  for (let i = 0; i < count; i++) day = previousBankDayIso(day)
  return day
}

/**
 * The booked rows that tell how long a saldo has stood below zero: those
 * after `after`, up to the day the saldo was fetched (a row of a later day is
 * not in it). Null when the saldo asks for no debt: not below zero by
 * SKATTEKONTO_DEBT_FLOOR, of unknown age, or older than SALDO_DAYS.
 */
export function skattekontoDebtWindow(
  balance: number,
  fetchedAtMs: number | null,
  today: string,
): { after: string; through: string } | null {
  if (!(balance <= -SKATTEKONTO_DEBT_FLOOR) || fetchedAtMs === null) return null
  const through = todayIsoStockholm(new Date(fetchedAtMs))
  if (daysBetweenIso(through, today) > SALDO_DAYS) return null
  return { after: bankDaysBefore(through, STANDING_BANK_DAYS), through }
}

/**
 * What has been missing on every day of the window: the smallest debt the
 * account closed a day with, read backwards from the saldo through the rows
 * booked since. 0 when it closed one of the days above the floor. A charge
 * drawn yesterday on top of an older debt leaves the older debt.
 */
export function standingSkattekontoDebt(balance: number, booked: readonly SkattekontoMovement[]): number {
  const byDay = new Map<string, number>()
  for (const row of booked) {
    byDay.set(row.transaktionsdatum, (byDay.get(row.transaktionsdatum) ?? 0) + Number(row.belopp_skatteverket))
  }
  let closing = balance
  let debt = -balance
  for (const day of [...byDay.keys()].sort().reverse()) {
    closing = roundOre(closing - byDay.get(day)!)
    debt = Math.min(debt, -closing)
  }
  return debt >= SKATTEKONTO_DEBT_FLOOR ? roundOre(debt) : 0
}

/**
 * What is left to ask for of a standing debt; 0 under the floor. `draws` are
 * the coming days, earliest first, and `covered` says what the payments on
 * their way cover by the last day they may go out on (null: whatever their day).
 *
 * The skattekonto is one pot, so what goes out before the next charge's own
 * payment day (skattekontoPaymentDayFor) pays the debt first. What goes out on
 * that day is the charge's: the debt would cost kostnadsränta until then.
 *
 * Never more than is missing at a coming draw once the payments in time for it
 * have arrived, nor once all of them have: whoever pays what is asked for never
 * pays more than Skatteverket draws.
 */
export function skattekontoDebtLeft(input: {
  standing: number
  balance: number
  draws: readonly Pick<SkattekontoDraw, 'due' | 'amount'>[]
  covered: (by: string | null) => number
}): number {
  const { standing, balance, draws, covered } = input
  const next = draws.find((draw) => draw.amount > 0)
  let left = standing - covered(next ? previousBankDayIso(previousBankDayIso(next.due)) : null)
  let needed = -balance
  for (const draw of draws) {
    needed += draw.amount
    left = Math.min(left, needed - covered(draw.due))
  }
  left = roundOre(Math.min(left, needed - covered(null)))
  return left >= SKATTEKONTO_DEBT_FLOOR ? left : 0
}

/**
 * Whether a charge is drawn so soon that one payment should cover it and the
 * debt. A charge further away is asked for on its own day: the debt costs
 * kostnadsränta now and must not wait for it.
 */
export function isSkattekontoChargeNear(due: string, today: string): boolean {
  return bankDaysBefore(due, STANDING_BANK_DAYS) <= today
}
