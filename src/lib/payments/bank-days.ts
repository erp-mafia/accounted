/**
 * A bank executes a payment on a banking day, and Open Payments takes an
 * execution date only when it is "a valid banking day, not a weekend or
 * holiday, between 1 day and 12 months from today" (its EXECUTION_DATE_INVALID). Same-day payments are therefore
 * never offered: the earliest date is the first banking day after today, and
 * every date that leaves here is a banking day on or after the one asked for.
 * A date past the twelve months is refused (executionDateTooFarAhead), never
 * moved: the payment would leave before the day it was made for.
 */

import { addMonthsIso } from '@/lib/dates/iso'
import { getNextBankingDay, isBankingDay } from '@/lib/tax/swedish-holidays'

function toIso(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** YYYY-MM-DD of the first banking day on or after the given YYYY-MM-DD. */
export function nextBankDayIso(iso: string): string {
  const [year, month, day] = iso.split('-').map(Number)
  // Local noon: the day never shifts whatever the process time zone is.
  return toIso(getNextBankingDay(new Date(year, month - 1, day, 12)))
}

/**
 * YYYY-MM-DD of the first banking day strictly after today: the earliest
 * execution date the provider accepts. Today is the Stockholm date.
 */
export function earliestExecutionDateIso(today: string): string {
  const [year, month, day] = today.split('-').map(Number)
  return toIso(getNextBankingDay(new Date(year, month - 1, day + 1, 12)))
}

/**
 * The execution date for the day someone wanted: the first banking day on or
 * after it, and never before the earliest the provider accepts.
 */
export function executionDateFor(wanted: string, today: string): string {
  const earliest = earliestExecutionDateIso(today)
  const onOrAfter = nextBankDayIso(wanted)
  return onOrAfter < earliest ? earliest : onOrAfter
}

/** YYYY-MM-DD of the last banking day within twelve months of today: the latest execution date the provider accepts. */
export function latestExecutionDateIso(today: string): string {
  return bankDayOnOrBeforeIso(addMonthsIso(today, 12))
}

export interface TooFarAheadRefusal {
  ok: false
  code: 'PAYMENT_DATE_TOO_FAR_AHEAD'
  details: { execution_date: string; latest_execution_date: string; payment_order_ids?: string[] }
  /** The refusal's own sentence where it is about some of several orders; the registry's otherwise. */
  messageSv?: string
  messageEn?: string
}

/**
 * The refusal of a payment whose execution date is further ahead than the
 * provider accepts, or null for one it takes. Asked before an order is made:
 * the bank refuses the create otherwise, and the order fails for good (the
 * last month of next year's preliminary tax, laid out in December, is more
 * than twelve months away).
 */
export function executionDateTooFarAhead(executionDate: string, today: string): TooFarAheadRefusal | null {
  const latest = latestExecutionDateIso(today)
  if (executionDate <= latest) return null
  return { ok: false, code: 'PAYMENT_DATE_TOO_FAR_AHEAD', details: { execution_date: executionDate, latest_execution_date: latest } }
}

/** The same refusal for orders about to be signed, naming those too far ahead and the furthest day among them. */
export function ordersTooFarAhead(orders: Array<{ id: string; requested_execution_date: string }>, today: string): TooFarAheadRefusal | null {
  const latest = latestExecutionDateIso(today)
  const far = orders.filter((o) => o.requested_execution_date > latest)
  if (far.length === 0) return null
  const furthest = far.map((o) => o.requested_execution_date).sort().at(-1)!
  return {
    ok: false,
    code: 'PAYMENT_DATE_TOO_FAR_AHEAD',
    details: { execution_date: furthest, latest_execution_date: latest, payment_order_ids: far.map((o) => o.id) },
    messageSv: `Betalningar med betalningsdag efter ${latest} kan inte signeras än: banken tar emot betalningar högst tolv månader fram. Signera de andra utan dem, eller makulera dem och lägg upp dem med en tidigare dag.`,
    messageEn: `Payments with a payment day after ${latest} cannot be signed yet: the bank takes payments at most twelve months ahead. Sign the others without them, or cancel them and prepare them again with an earlier day.`,
  }
}

/**
 * YYYY-MM-DD of the last banking day on or before the given YYYY-MM-DD: the
 * day a payment due on a weekend or holiday leaves so it still lands by its
 * due date instead of the next banking day after it.
 */
export function bankDayOnOrBeforeIso(iso: string): string {
  const [year, month, day] = iso.split('-').map(Number)
  // Local noon, as above.
  return isBankingDay(new Date(year, month - 1, day, 12)) ? iso : previousBankDayIso(iso)
}

/**
 * YYYY-MM-DD of the last banking day strictly before the given YYYY-MM-DD.
 * A salary file to Swedbank asks for this day before payday: Swedbank's
 * requested execution date is its debit day, and a salary reaches the
 * employee the banking day after it (MIG 2.0 Appendix, Salary Payments).
 * Länsförsäkringar's guide asks for the same day (MIG v1.1, 2.3.6).
 */
export function previousBankDayIso(iso: string): string {
  const [year, month, day] = iso.split('-').map(Number)
  // Local noon, as above.
  const date = new Date(year, month - 1, day, 12)
  // An unparseable date never reaches the loop: it would never meet a banking day.
  if (Number.isNaN(date.getTime())) throw new Error(`Ogiltigt datum: ${iso}`)
  do {
    date.setDate(date.getDate() - 1)
  } while (!isBankingDay(date))
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
