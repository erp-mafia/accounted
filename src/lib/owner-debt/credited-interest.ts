/**
 * Kontoförd ränta on what the company owes its owner: interest that is not
 * paid out but credited to the owner's account (2893), with the preliminary
 * tax on it withheld (2710). Booked as D 84xx gross / K 2710 tax / K 2893 net,
 * so the net itself earns interest from the day it is credited.
 *
 * The model is the owner's own day-count specification:
 *
 * - the debt is the sum of every movement on the owner accounts (loans,
 *   utlägg, decided and paid dividends, löneskuld), credit raising it;
 * - between two dates the debt standing after the earlier date earns
 *   debt × days × annual rate / 365, the rate being the one of the later
 *   date's year; every 31 December is a date of its own, so a year's days are
 *   charged at that year's rate;
 * - interest accumulates unrounded; each booked kontoförd ränta takes its
 *   gross out of the accumulation (so a booking rounded to whole kronor
 *   carries the öre difference to the next one) and its net into the debt;
 * - a movement registered after a kontoförd ränta that covered its date
 *   (an utlägg dated back into an already credited period) never earned
 *   interest in that booking: the uppräkning is that interest, from the
 *   movement's date to the covering booking's date, rounded to whole kronor
 *   and credited apart;
 * - what is left accumulated through `through` is the new kontoförd ränta,
 *   rounded to whole kronor; tax is the rounded gross times the tax rate,
 *   rounded (half away from zero, as a spreadsheet's ROUND).
 *
 * Pure: no reads, no writes. The ledger side is credited-interest-ledger.ts.
 */
import { roundOre } from '@/lib/money'

export const CREDITED_INTEREST_TAX_RATE = 0.3

/** One movement on an owner account: credit minus debit (positive = the company owes more). */
export interface OwnerDebtMovement {
  date: string
  amount: number
  /** The day the movement was registered (Stockholm date), for the uppräkning. */
  registeredOn: string
  ref: string
}

/** A kontoförd ränta already booked: gross on 84xx, tax on 2710, net credited to the owner. */
export interface BookedCreditedInterest {
  date: string
  gross: number
  tax: number
  net: number
  registeredOn: string
  ref: string
  entryId?: string
}

export interface CreditedInterestInput {
  /** Debt standing at the start of `from` (credit minus debit before it). */
  openingDebt: number
  from: string
  through: string
  movements: readonly OwnerDebtMovement[]
  booked: readonly BookedCreditedInterest[]
  /** Annual rate in percent for a calendar year, or null when unknown. */
  annualRatePct: (year: number) => number | null
  taxRate?: number
}

export interface InterestStep {
  date: string
  days: number
  ratePct: number
  debtBefore: number
  interest: number
  /** Accumulated, not yet credited interest after the date's bookings. */
  accumulated: number
  /** Debt after the date's movements and bookings. */
  debtAfter: number
}

export interface CreditedAmount {
  gross: number
  tax: number
  net: number
}

export interface UppraekningItem {
  ref: string
  date: string
  until: string
  amount: number
  interest: number
}

export interface CreditedInterestResult {
  steps: InterestStep[]
  /** Interest on movements registered after a kontoförd ränta that covered their date. Null when none. */
  uppraekning: (CreditedAmount & { items: UppraekningItem[] }) | null
  /** The new kontoförd ränta through `through` (after the uppräkning). Null when it rounds to 0 or below. */
  credit: (CreditedAmount & { from: string; through: string }) | null
  /** Accumulated interest left after the new credits (the öre carried forward). */
  residual: number
  /** Debt after the new credits. */
  debtAfter: number
  /** Years in the period with no known rate; nothing is computed when non-empty. */
  missingRateYears: number[]
}

/** Whole kronor, half away from zero (spreadsheet ROUND). */
export function roundKronorHalfAway(n: number): number {
  const ore = roundOre(Math.abs(n))
  const whole = Math.round(ore)
  const signed = n < 0 ? -whole : whole
  return signed === 0 ? 0 : signed
}

export function creditedTax(gross: number, taxRate = CREDITED_INTEREST_TAX_RATE): number {
  return roundKronorHalfAway(roundKronorHalfAway(gross) * taxRate)
}

const DAY_MS = 86_400_000

function dayNumber(iso: string): number {
  return Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / DAY_MS
}

function yearOf(iso: string): number {
  return Number(iso.slice(0, 4))
}

/** Interest on `amount` from `start` to `end` (days after start through end), each year at its own rate. */
function interestBetween(amount: number, start: string, end: string, ratePct: (year: number) => number): number {
  let sum = 0
  let cursor = start
  while (dayNumber(cursor) < dayNumber(end)) {
    const year = yearOf(cursor)
    const yearEnd = `${year}-12-31`
    const stop = dayNumber(yearEnd) < dayNumber(end) && dayNumber(yearEnd) > dayNumber(cursor) ? yearEnd : end
    // Days ending in `stop` belong to stop's year (a 31 December stop is in its own year).
    sum += (amount * (dayNumber(stop) - dayNumber(cursor)) * ratePct(yearOf(stop))) / 100 / 365
    cursor = stop
  }
  return sum
}

export function computeCreditedInterest(input: CreditedInterestInput): CreditedInterestResult {
  const taxRate = input.taxRate ?? CREDITED_INTEREST_TAX_RATE
  const inRange = (d: string) => d >= input.from && d <= input.through
  const movements = input.movements.filter((m) => inRange(m.date))
  const booked = input.booked.filter((b) => inRange(b.date))

  const missingRateYears: number[] = []
  for (let y = yearOf(input.from); y <= yearOf(input.through); y++) {
    if (input.annualRatePct(y) === null) missingRateYears.push(y)
  }
  if (missingRateYears.length > 0) {
    return { steps: [], uppraekning: null, credit: null, residual: 0, debtAfter: input.openingDebt, missingRateYears }
  }
  const rate = (year: number) => input.annualRatePct(year) as number

  const dates = new Set<string>([input.from, input.through])
  for (const m of movements) dates.add(m.date)
  for (const b of booked) dates.add(b.date)
  for (let y = yearOf(input.from); y < yearOf(input.through); y++) dates.add(`${y}-12-31`)
  const ordered = [...dates].filter(inRange).sort()

  const steps: InterestStep[] = []
  let debt = input.openingDebt
  let accumulated = 0
  let prev: string | null = null
  for (const date of ordered) {
    const days = prev === null ? 0 : dayNumber(date) - dayNumber(prev)
    const ratePct = rate(yearOf(date))
    const debtBefore = debt
    const interest = (debtBefore * days * ratePct) / 100 / 365
    accumulated += interest
    for (const m of movements) if (m.date === date) debt += m.amount
    for (const b of booked) {
      if (b.date !== date) continue
      accumulated -= b.gross
      debt += b.net
    }
    steps.push({ date, days, ratePct, debtBefore, interest, accumulated, debtAfter: debt })
    prev = date
  }

  // A movement registered after a booking that covered its date: the booking's gross left it out.
  const items: UppraekningItem[] = []
  for (const m of movements) {
    let until: string | null = null
    for (const b of booked) {
      if (b.date >= m.date && m.registeredOn > b.registeredOn && (until === null || b.date > until)) until = b.date
    }
    if (until === null || until === m.date) continue
    items.push({ ref: m.ref, date: m.date, until, amount: m.amount, interest: interestBetween(m.amount, m.date, until, rate) })
  }
  let uppraekning: CreditedInterestResult['uppraekning'] = null
  if (items.length > 0) {
    const gross = roundKronorHalfAway(items.reduce((n, i) => n + i.interest, 0))
    if (gross > 0) {
      const tax = creditedTax(gross, taxRate)
      uppraekning = { gross, tax, net: gross - tax, items }
      accumulated -= gross
      debt += gross - tax
    }
  }

  const lastBooked = booked.reduce<string | null>((d, b) => (d === null || b.date > d ? b.date : d), null)
  let credit: CreditedInterestResult['credit'] = null
  const gross = roundKronorHalfAway(accumulated)
  if (gross > 0) {
    const tax = creditedTax(gross, taxRate)
    credit = { gross, tax, net: gross - tax, from: lastBooked ?? input.from, through: input.through }
    accumulated -= gross
    debt += gross - tax
  }

  return { steps, uppraekning, credit, residual: accumulated, debtAfter: roundOre(debt), missingRateYears }
}

export interface SchedulePeriod {
  from: string
  through: string
  /** What the period should have credited, had every earlier period been credited right on time. */
  correct: CreditedAmount
  /** What was booked on `through` (null for a period not booked yet). */
  booked: CreditedAmount | null
  /** correct − booked (the whole correct amount when nothing is booked). */
  difference: CreditedAmount
  bookedRefs: string[]
}

export interface ScheduleStep {
  date: string
  days: number
  ratePct: number
  debtBefore: number
  interest: number
  /** Movements of the day (credit positive), refs included. */
  movements: { ref: string; amount: number }[]
  /** The period credited on this day, when it is a booking day. */
  credited: CreditedAmount | null
  debtAfter: number
}

export interface CorrectScheduleResult {
  periods: SchedulePeriod[]
  steps: ScheduleStep[]
  /** Corrections already booked, summed. */
  correctionsBooked: CreditedAmount
  /** Sum of the booked periods' differences less the corrections already booked: the correction still to book. */
  correction: CreditedAmount
  /** Debt after every period, had the correct amounts been credited. */
  debtAfter: number
  residual: number
  missingRateYears: number[]
}

const ZERO: CreditedAmount = { gross: 0, tax: 0, net: 0 }

function addAmounts(a: CreditedAmount, b: CreditedAmount, sign = 1): CreditedAmount {
  return { gross: roundOre(a.gross + sign * b.gross), tax: roundOre(a.tax + sign * b.tax), net: roundOre(a.net + sign * b.net) }
}

/**
 * The kontoförd ränta as it should have been: every booking date (the booked
 * ones plus `plannedDates`) credits round(accumulated) of that day, and its
 * net earns interest from then on until the owner takes it out (ränta på
 * ränta, through the debt). Every movement counts from its own date, also one
 * registered later. Compared period by period with what was booked, the sum
 * of the booked periods' differences, less the corrections already booked,
 * is the correction still to book; a planned date's period is a new credit.
 */
export function computeCorrectSchedule(
  input: Omit<CreditedInterestInput, 'through'> & { plannedDates: readonly string[]; corrections?: readonly BookedCreditedInterest[] },
): CorrectScheduleResult {
  const taxRate = input.taxRate ?? CREDITED_INTEREST_TAX_RATE
  const correctionsBooked = (input.corrections ?? []).reduce<CreditedAmount>((s, c) => addAmounts(s, c), ZERO)
  const bookedByDate = new Map<string, BookedCreditedInterest[]>()
  for (const b of input.booked) if (b.date >= input.from) bookedByDate.set(b.date, [...(bookedByDate.get(b.date) ?? []), b])
  const bookingDates = [...new Set([...bookedByDate.keys(), ...input.plannedDates])].sort()
  const through = bookingDates[bookingDates.length - 1] ?? input.from
  const movements = input.movements.filter((m) => m.date >= input.from && m.date <= through)

  const missingRateYears: number[] = []
  for (let y = yearOf(input.from); y <= yearOf(through); y++) if (input.annualRatePct(y) === null) missingRateYears.push(y)
  if (missingRateYears.length > 0) {
    return { periods: [], steps: [], correctionsBooked, correction: ZERO, debtAfter: input.openingDebt, residual: 0, missingRateYears }
  }
  const rate = (year: number) => input.annualRatePct(year) as number

  const dates = new Set<string>([input.from, ...bookingDates, ...movements.map((m) => m.date)])
  for (let y = yearOf(input.from); y < yearOf(through); y++) dates.add(`${y}-12-31`)
  const ordered = [...dates].filter((d) => d >= input.from && d <= through).sort()
  const bookingSet = new Set(bookingDates)

  const periods: SchedulePeriod[] = []
  const steps: ScheduleStep[] = []
  let debt = input.openingDebt
  let accumulated = 0
  let prev: string | null = null
  let periodFrom = input.from
  for (const date of ordered) {
    const days = prev === null ? 0 : dayNumber(date) - dayNumber(prev)
    const ratePct = rate(yearOf(date))
    const debtBefore = debt
    const interest = (debtBefore * days * ratePct) / 100 / 365
    accumulated += interest
    const dayMovements = movements.filter((m) => m.date === date)
    for (const m of dayMovements) debt += m.amount
    let credited: CreditedAmount | null = null
    if (bookingSet.has(date)) {
      const gross = Math.max(0, roundKronorHalfAway(accumulated))
      const tax = creditedTax(gross, taxRate)
      credited = { gross, tax, net: gross - tax }
      accumulated -= gross
      debt += credited.net
      const bookedHere = bookedByDate.get(date) ?? []
      const booked = bookedHere.length === 0 ? null : bookedHere.reduce<CreditedAmount>((s, b) => addAmounts(s, b), ZERO)
      periods.push({ from: periodFrom, through: date, correct: credited, booked, difference: addAmounts(credited, booked ?? ZERO, -1), bookedRefs: bookedHere.map((b) => b.ref) })
      periodFrom = date
    }
    steps.push({ date, days, ratePct, debtBefore, interest, movements: dayMovements.map((m) => ({ ref: m.ref, amount: m.amount })), credited, debtAfter: debt })
    prev = date
  }
  const differences = periods.filter((p) => p.booked !== null).reduce<CreditedAmount>((s, p) => addAmounts(s, p.difference), ZERO)
  return {
    periods,
    steps,
    correctionsBooked,
    correction: addAmounts(differences, correctionsBooked, -1),
    debtAfter: roundOre(debt),
    residual: accumulated,
    missingRateYears,
  }
}
