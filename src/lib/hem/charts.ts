/**
 * The geometry of Hem's two charts, as shares of the drawing (0 to 1), so the
 * page draws them at any width without measuring itself: the course of the
 * bank balance through the known payments, and the result month by month.
 * Pure: the figures come from lib/forecast/known-left.ts and the KPI report.
 */
import { addMonths, monthOf } from '@/lib/forecast/calendar'
import type { KnownPaymentGroup, KnownPaymentStep } from '@/lib/forecast/known-left'
import { daysBetweenIso } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'

/* ------------------------------------------------------------ bank balance */

/** How many payment days are named; the rest are read by pointing at them. */
const NAMED_DAYS = 4
/** Room a name and a date take, as a share of the width: named days stand at least this far apart. */
const NAME_ROOM = 0.16
/** Past here the last amount stands over the line, so a name goes before its step instead of after it. */
const LAST_NAME_AFTER = 0.74
/** No date past here: the last day's own date stands there. */
const LAST_DATE_AT = 0.86
/** Room kept under the lowest balance, as a share of the span, when the balance never reaches zero. */
const FLOOR_ROOM = 0.6

export interface BankCurveDay {
  date: string
  /** Where on the time axis the money leaves. */
  x: number
  /** What leaves that day, and for what. */
  amount: number
  groups: KnownPaymentGroup[]
  /** The balance once it has left. */
  after: number
  /** Its height on the drawing. */
  y: number
  /** Where the day's name has room, after its step or before it; null for a day that is not named. */
  name: 'after' | 'before' | null
}

export interface BankCurve {
  /** The height of the balance today, before anything leaves. */
  startY: number
  /** The height of zero, when the balance passes it. */
  zeroY: number | null
  days: BankCurveDay[]
}

/**
 * The balance falls on each day a known payment leaves the bank. The drawing
 * does not start at zero while the balance stays above it: against a large
 * balance the payments would otherwise not be seen at all.
 */
export function bankCurve(input: { today: string; through: string; balance: number; steps: readonly KnownPaymentStep[] }): BankCurve {
  const length = Math.max(1, daysBetweenIso(input.today, input.through))
  const byDate = new Map<string, { amount: number; groups: KnownPaymentGroup[] }>()
  for (const step of input.steps) {
    const day = byDate.get(step.date) ?? { amount: 0, groups: [] }
    day.amount = roundOre(day.amount + step.amount)
    if (!day.groups.includes(step.group)) day.groups.push(step.group)
    byDate.set(step.date, day)
  }
  let balance = input.balance
  const days = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, { amount, groups }]) => {
      balance = roundOre(balance - amount)
      return { date, x: Math.min(1, Math.max(0, daysBetweenIso(input.today, date) / length)), amount, groups, after: balance }
    })

  const top = Math.max(input.balance, 0)
  const lowest = balance
  const span = top - lowest || Math.abs(top) || 1
  const bottom = lowest < 0 ? lowest : Math.max(0, lowest - span * FLOOR_ROOM)
  const y = (value: number) => (value - bottom) / (top - bottom || 1)

  // The largest payments are named first, wherever there is room.
  const named = new Set<string>()
  for (const day of [...days].sort((a, b) => b.amount - a.amount)) {
    if (named.size === NAMED_DAYS) break
    if (day.x > LAST_DATE_AT) continue
    if (days.some((other) => named.has(other.date) && Math.abs(other.x - day.x) < NAME_ROOM)) continue
    named.add(day.date)
  }
  return {
    startY: y(input.balance),
    zeroY: lowest < 0 ? y(0) : null,
    days: days.map((day) => ({ ...day, y: y(day.after), name: named.has(day.date) ? (day.x > LAST_NAME_AFTER ? 'before' : 'after') : null })),
  }
}

/** The line and the area under it as SVG paths over a 100 by 100 drawing, y downwards. */
export function bankCurvePaths(curve: BankCurve): { line: string; area: string } {
  const at = (share: number) => Number((share * 100).toFixed(2))
  let line = `M0 ${at(1 - curve.startY)}`
  for (const day of curve.days) line += `H${at(day.x)}V${at(1 - day.y)}`
  line += 'H100'
  return { line, area: `${line}V100H0Z` }
}

/* --------------------------------------------------------- result by month */

export interface ResultBar {
  /** 1 to 12. */
  month: number
  net: number
  /** The bar's height, and whether it stands under the line. */
  height: number
  below: boolean
  /** The running month is drawn as unfinished; one that has not begun has no bar. */
  state: 'done' | 'running' | 'ahead'
}

export interface ResultBars {
  /** Where zero stands, from the top. */
  zero: number
  bars: ResultBar[]
}

/** The KPI report's months from the first month of its period on; what is booked ahead has no bar, so it does not set the scale. */
export function resultBars(months: ReadonlyArray<{ net: number }>, periodStart: string, today: string): ResultBars {
  const running = monthOf(today)
  const begun = months.filter((_, index) => addMonths(monthOf(periodStart), index) <= running)
  const highest = Math.max(0, ...begun.map((m) => m.net))
  const deepest = Math.max(0, ...begun.map((m) => -m.net))
  const span = highest + deepest || 1
  return {
    zero: highest + deepest === 0 ? 1 : highest / span,
    bars: months.map((m, index) => {
      const month = addMonths(monthOf(periodStart), index)
      return {
        month: Number(month.slice(5, 7)),
        net: m.net,
        height: Math.abs(m.net) / span,
        below: m.net < 0,
        state: month < running ? 'done' : month === running ? 'running' : 'ahead',
      }
    }),
  }
}
