/**
 * Shift-premium engine: pure functions that turn worked-day shifts plus
 * configured premium rules into salary line items.
 *
 * Boundary rules:
 *   - A day's shifts (worked-shifts.ts) are intersected with the rule windows
 *     one by one: the time between two of them is a break and gets nothing.
 *   - A premium is never paid for more of a day than its hours. When the
 *     shifts are longer than the hours, a break is in there that nobody has
 *     placed: the best paid minutes are kept, up to the hours, and the day is
 *     named (`daysToCheck`) if it matters where the break was. When they are
 *     shorter, nobody has said when the rest was worked: it gets no premium,
 *     and the day is named if it could have had one.
 *   - A day without times is read as 08:00-17:00 (`ASSUMED_SHIFT`), the
 *     office day it was always taken for, up to its hours. When that guess
 *     pays a premium the day is named too, unless every minute of the date
 *     pays the same: then the times do not matter and all its hours count.
 *   - Shifts where end_time <= start_time are treated as wrapping past
 *     midnight (e.g. 22:00-06:00 covers 22:00-24:00 the same day and
 *     00:00-06:00 the next day). Both halves are intersected separately.
 *   - Every minute is judged on the calendar date it falls on: the weekday,
 *     the public-holiday gate of ob_holiday rules and the rule's validity
 *     (valid_from, valid_to). The part of a night shift after midnight is
 *     therefore paid under the rule valid the next day, so a rate step on
 *     2026-04-01 applies from 00:00 that day. The line it lands on stays
 *     keyed by the shift's work_date.
 *
 * Amount forms (ShiftPremiumRule.amount_form, migration 20261027213119):
 *   - percent_of_hourly: hourly wage x premium_percent / 100. The hourly wage
 *     is the employee's (PremiumPayBasis.hourlyRate) unless the rule names
 *     the agreement's own hourly_divisor, which prices a monthly-paid
 *     employee's hour as full-time månadslön / hourly_divisor (Handels 166).
 *   - monthly_divisor: månadslön / monthly_divisor. Monthly-paid employees
 *     only: an hourly-paid employee has no månadslön, so the rule does not
 *     apply to them at all (a lower rule may then win their minutes; the
 *     rules service refuses to name an hourly-paid employee on such a rule).
 *     OB rules divide the actual (degree-adjusted) månadslön; övertid rules
 *     divide the full-time månadslön, because the agreements that use övertid
 *     divisors raise a part-timer's salary to full time first (Almega
 *     Tjänsteföretag 5.3.2, Teknikavtalet tjänstemän § 8 mom 3:2).
 *   - sek_per_hour: a fixed amount per hour, whatever the pay.
 *
 * Overlap resolution:
 *   - Multiple active rules may apply to the same minute of a shift. Each
 *     minute is awarded to exactly one rule, so totals never double-count:
 *     the higher `priority` wins; at equal priority the rule paying the most
 *     per hour for this employee wins (the agreements' "only the highest
 *     applies", Handels § 8 anm.); a remaining tie goes to the lower rule id
 *     so the result never depends on the order the rules were read in.
 *   - "No OB on overtime hours" (Byggavtalet § 2 p. 5, Almega 7.1, Teknik
 *     förskjuten arbetstid p. 6) is an övertid rule with a higher priority
 *     than the OB rules on the same window. Övertid itself is a window like
 *     OB: nothing here compares the worked hours with a schedule.
 *
 * The engine is intentionally side-effect-free. The orchestrator
 * (run-calculation.ts) fetches the rules, runs `computePremiums`, and
 * persists the result as salary_line_items with the rule's provenance
 * (source_premium_rule_id, premium_basis). The settings editor calls the same
 * function for its live example, so the two can never disagree.
 */

import type { ShiftPremiumAmountForm, ShiftPremiumItemType, ShiftPremiumRule } from '@/types'
import { isSwedishHolidayISO } from '@/lib/tax/swedish-holidays'
import { roundOre } from '@/lib/money'
import { degreeAdjustedMonthlySalary, hourlyDivisor } from './work-schedule'
import {
  clockMinutes,
  MINUTES_PER_DAY,
  shiftSpans,
  shiftsOfDay,
  spansByDate,
  type DatedSpan,
  type ShiftSpan,
  type WorkedShift,
} from './worked-shifts'

// ============================================================
// Types
// ============================================================

/** A premium rule as the engine reads it: not whose it is, nor when it was written. */
export type PremiumRule = Omit<ShiftPremiumRule, 'company_id' | 'created_at' | 'updated_at' | 'created_by'>

export interface WorkedDayShift {
  /** ISO date (YYYY-MM-DD). */
  work_date: string
  /** Hours worked, breaks not counted. No premium is paid for more than these. */
  hours: number
  /** Optional explicit shift start ('HH:MM' or 'HH:MM:SS'). */
  start_time?: string | null
  /** Optional explicit shift end ('HH:MM' or 'HH:MM:SS'). */
  end_time?: string | null
  /** The day's shifts when there are several: start_time and end_time are then the first start and the last end. */
  shifts?: WorkedShift[] | null
}

/**
 * The pay a premium is priced from, for one employee in one run. Built by
 * `premiumPayBasis` so the calculation and the settings example agree.
 */
export interface PremiumPayBasis {
  /** The percent_of_hourly base without a rule hourly_divisor. */
  hourlyRate: number
  /**
   * Monthly-paid employees only: the run's full-time månadslön and the
   * degree-adjusted (actual) one. Absent for hourly-paid employees, which is
   * what keeps monthly_divisor rules away from them.
   */
  monthlySalary?: { fullTime: number; actual: number }
}

/** What the rate was applied to, frozen on the line (premium_basis.base). */
export type PremiumBaseKind = 'hourly_rate' | 'monthly_salary' | 'full_time_monthly_salary' | 'none'

/**
 * The rule as the calculation used it, stored on the payslip line
 * (salary_line_items.premium_basis) next to source_premium_rule_id: enough
 * to explain the amount after the rule has changed or ended.
 */
export interface PremiumBasis {
  v: 1
  rule_id: string
  rule_name: string
  item_type: ShiftPremiumItemType
  amount_form: ShiftPremiumAmountForm
  premium_percent: number | null
  monthly_divisor: number | null
  sek_per_hour: number | null
  hourly_divisor: number | null
  valid_from: string | null
  valid_to: string | null
  priority: number
  base: { kind: PremiumBaseKind; amount: number | null }
  /** Kronor per hour, to the öre (the amount itself is computed unrounded). */
  rate_per_hour: number
  work_date: string
  hours: number
}

export interface ShiftPremiumLineItem {
  itemType: ShiftPremiumItemType
  /** Description rendered on the payslip and verifikat. */
  description: string
  /** Date the premium applies to (the worked day). */
  workDate: string
  /** Hours actually covered by the winning rule. */
  hours: number
  /** Premium amount: hours x the rule's rate per hour, rounded to the öre. */
  amount: number
  /** Rule id used (salary_line_items.source_premium_rule_id). */
  sourceRuleId: string
  /** The rule as used (salary_line_items.premium_basis). */
  basis: PremiumBasis
}

// ============================================================
// Constants
// ============================================================

/** What a day without times is read as: 08:00 to 17:00. */
const ASSUMED_SHIFT: ShiftSpan = { start: 8 * 60, end: 17 * 60 }

const WHOLE_DAY: ShiftSpan = { start: 0, end: MINUTES_PER_DAY }

/**
 * In hours, as the day's own: shifts and hours that differ by this much leave
 * something out, a break or a time. A smaller difference is how the hours were
 * rounded (time systems round to a quarter): there is nothing to ask about.
 */
const SHORTEST_TO_NAME = 0.25

const OVERTIME_TYPES: ReadonlySet<ShiftPremiumItemType> = new Set(['overtime_50', 'overtime_100'])

// ============================================================
// Pay basis and price
// ============================================================

/**
 * The pay basis of one employee:
 *   - hourly-paid: the stored hourly_rate, no månadslön;
 *   - monthly-paid: degree-adjusted monthly salary / hourlyDivisor(hours_per_week)
 *     as the hourly wage (173 at the 40h default, the exact 52-week formula
 *     for other schedules; arbetsschema-lite), plus the full-time and the
 *     actual månadslön for the divisor forms. monthly_salary is the
 *     full-time salary and hours_per_week the part-time schedule, so the raw
 *     column over the part-time divisor would price a 10 % employee's hour
 *     ten times too high.
 */
export function premiumPayBasis(emp: {
  salary_type: 'monthly' | 'hourly'
  hourly_rate: number | null
  monthly_salary: number | null
  employment_degree: number | null
  hours_per_week?: number | null
}): PremiumPayBasis {
  if (emp.salary_type === 'hourly') return { hourlyRate: emp.hourly_rate || 0 }
  const fullTime = emp.monthly_salary || 0
  const actual = degreeAdjustedMonthlySalary(fullTime, emp.employment_degree)
  return {
    hourlyRate: actual > 0 ? roundOre(actual / hourlyDivisor(emp.hours_per_week)) : 0,
    monthlySalary: { fullTime, actual },
  }
}

export interface RulePrice {
  /** Unrounded kronor per hour: the overlap tie-break. */
  ratePerHour: number
  base: { kind: PremiumBaseKind; amount: number | null }
  /** Amount for a number of hours, rounded to the öre. */
  amountFor: (hours: number) => number
}

/**
 * The price of one hour under `rule` for this employee, or null when the
 * rule's form does not apply to the employee's pay (monthly_divisor for an
 * hourly-paid employee). The amount multiplies before it divides, in the
 * order the agreements state it (månadslön x timmar / delare), and rounds
 * once.
 */
export function priceRule(rule: PremiumRule, pay: PremiumPayBasis): RulePrice | null {
  const form: ShiftPremiumAmountForm = rule.amount_form ?? 'percent_of_hourly'
  if (form === 'sek_per_hour') {
    const sek = Number(rule.sek_per_hour ?? 0)
    return {
      ratePerHour: sek,
      base: { kind: 'none', amount: null },
      amountFor: (hours) => roundOre(sek * hours),
    }
  }
  if (form === 'monthly_divisor') {
    const divisor = Number(rule.monthly_divisor ?? 0)
    if (!pay.monthlySalary || divisor <= 0) return null
    const fullTimeBasis = OVERTIME_TYPES.has(rule.item_type)
    const salary = fullTimeBasis ? pay.monthlySalary.fullTime : pay.monthlySalary.actual
    return {
      ratePerHour: salary / divisor,
      base: { kind: fullTimeBasis ? 'full_time_monthly_salary' : 'monthly_salary', amount: salary },
      amountFor: (hours) => roundOre((salary * hours) / divisor),
    }
  }
  const percent = Number(rule.premium_percent ?? 0)
  const agreementDivisor = rule.hourly_divisor == null ? 0 : Number(rule.hourly_divisor)
  if (agreementDivisor > 0 && pay.monthlySalary) {
    const salary = pay.monthlySalary.fullTime
    return {
      ratePerHour: (salary / agreementDivisor) * (percent / 100),
      base: { kind: 'full_time_monthly_salary', amount: salary },
      amountFor: (hours) => roundOre(((salary * hours) / agreementDivisor) * (percent / 100)),
    }
  }
  const hourly = pay.hourlyRate
  return {
    ratePerHour: hourly * (percent / 100),
    base: { kind: 'hourly_rate', amount: hourly },
    amountFor: (hours) => roundOre(hourly * hours * (percent / 100)),
  }
}

// ============================================================
// Helpers
// ============================================================

/** ISO weekday (1 = Mon … 7 = Sun) from a YYYY-MM-DD string. */
export function isoWeekdayFromDate(workDate: string): number {
  // Parse as UTC to avoid the user's local timezone shifting the day.
  const [y, m, d] = workDate.split('-').map((x) => parseInt(x, 10))
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay() // Sun=0…Sat=6
  return day === 0 ? 7 : day
}

/** The ISO date one day after `isoDate`, in UTC. */
export function nextIsoDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map((x) => parseInt(x, 10))
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10)
}

/** Shift a weekday by N days, staying in ISO 1..7. */
function shiftWeekday(weekday: number, offset: number): number {
  const next = ((weekday - 1 + offset) % 7 + 7) % 7
  return next + 1
}

interface DaySegment {
  weekday: number
  startMin: number
  endMin: number
}

/**
 * Resolve a rule's coverage windows into per-weekday segments.
 * Returns one entry per (primary weekday in rule.day_of_week × time half).
 * A rule whose end_time <= start_time wraps midnight; the second half then
 * lands on the weekday AFTER each listed primary day.
 */
function resolveRuleSegments(rule: PremiumRule): DaySegment[] {
  const startMin = clockMinutes(rule.start_time)
  const endMin = clockMinutes(rule.end_time)

  const segments: DaySegment[] = []

  for (const primaryDay of rule.day_of_week) {
    if (endMin > startMin) {
      segments.push({ weekday: primaryDay, startMin, endMin })
    } else if (startMin === endMin) {
      // 00:00-00:00 special case: full 24h coverage on the primary day only.
      segments.push({ weekday: primaryDay, startMin: 0, endMin: MINUTES_PER_DAY })
    } else {
      // Wrap past midnight.
      segments.push({ weekday: primaryDay, startMin, endMin: MINUTES_PER_DAY })
      segments.push({ weekday: shiftWeekday(primaryDay, 1), startMin: 0, endMin })
    }
  }

  return segments
}

/** True when the rule names everybody, or this employee. */
export function ruleAppliesToEmployee(rule: PremiumRule, employeeId: string): boolean {
  if (rule.applies_to_all_employees) return true
  return rule.applies_to_employee_ids.includes(employeeId)
}

/** True when the rule is valid on `isoDate` (both bounds inclusive, null = open). */
export function ruleValidOn(rule: Pick<ShiftPremiumRule, 'valid_from' | 'valid_to'>, isoDate: string): boolean {
  if (rule.valid_from && isoDate < rule.valid_from.slice(0, 10)) return false
  if (rule.valid_to && isoDate > rule.valid_to.slice(0, 10)) return false
  return true
}

interface PricedRule {
  rule: PremiumRule
  price: RulePrice
  segments: DaySegment[]
}

/** Priority first, then the rate per hour, then the lower id. */
function beats(a: PricedRule, b: PricedRule): boolean {
  if (a.rule.priority !== b.rule.priority) return a.rule.priority > b.rule.priority
  if (a.price.ratePerHour !== b.price.ratePerHour) return a.price.ratePerHour > b.price.ratePerHour
  return a.rule.id < b.rule.id
}

/** Consecutive minutes of a shift that one rule won, or that none covers. */
interface PricedMinutes {
  winner: PricedRule | null
  minutes: number
}

const rateOf = (part: PricedMinutes): number => part.winner?.price.ratePerHour ?? 0

const minutesOf = (parts: readonly PricedMinutes[]): number => parts.reduce((sum, part) => sum + part.minutes, 0)

/** What the minutes come to in kronor, unrounded. */
const worthOf = (parts: readonly PricedMinutes[]): number =>
  parts.reduce((sum, part) => sum + (rateOf(part) * part.minutes) / 60, 0)

/** Whether some minutes come to more than others, by an öre at least. */
const worthMore = (some: readonly PricedMinutes[], others: readonly PricedMinutes[]): boolean =>
  roundOre(worthOf(some) - worthOf(others)) > 0

/**
 * Every minute of the shifts, split at the rule boundaries, with the one rule
 * that wins it. Each is judged on the date it falls on: weekday, validity and
 * holiday.
 */
function priceShifts(shifts: readonly DatedSpan[], priced: readonly PricedRule[]): PricedMinutes[] {
  const parts: PricedMinutes[] = []
  for (const seg of shifts) {
    const weekday = isoWeekdayFromDate(seg.date)
    // ob_holiday rules fire only on a Swedish public holiday: day_of_week
    // alone is not enough (a regular Sunday is not a helgdag, Midsommarafton
    // on a Friday is). Judged on the date the minutes fall on.
    const isHoliday = isSwedishHolidayISO(seg.date)
    const candidates: Array<{ candidate: PricedRule; startMin: number; endMin: number }> = []
    for (const candidate of priced) {
      const { rule } = candidate
      if (rule.item_type === 'ob_holiday' && !isHoliday) continue
      if (!ruleValidOn(rule, seg.date)) continue
      for (const ruleSeg of candidate.segments) {
        if (ruleSeg.weekday !== weekday) continue
        const startMin = Math.max(seg.start, ruleSeg.startMin)
        const endMin = Math.min(seg.end, ruleSeg.endMin)
        if (endMin <= startMin) continue
        candidates.push({ candidate, startMin, endMin })
      }
    }

    // Build boundary set inside the shift segment.
    const boundaries = new Set<number>([seg.start, seg.end])
    for (const cand of candidates) {
      boundaries.add(cand.startMin)
      boundaries.add(cand.endMin)
    }
    const sorted = [...boundaries].sort((a, b) => a - b)

    for (let i = 0; i < sorted.length - 1; i++) {
      const subStart = sorted[i]
      const subEnd = sorted[i + 1]

      // Award this sub-interval to the winning candidate covering it.
      let winner: PricedRule | null = null
      for (const cand of candidates) {
        if (cand.startMin > subStart || cand.endMin < subEnd) continue
        if (!winner || beats(cand.candidate, winner)) {
          winner = cand.candidate
        }
      }
      parts.push({ winner, minutes: subEnd - subStart })
    }
  }
  return parts
}

/** At most `limit` minutes of the parts, the best paid (or the worst paid) kept. */
function keepMinutes(parts: readonly PricedMinutes[], limit: number, keep: 'best' | 'worst'): PricedMinutes[] {
  if (minutesOf(parts) <= limit) return [...parts]
  const order = keep === 'best' ? -1 : 1
  const kept: PricedMinutes[] = []
  let left = limit
  for (const part of [...parts].sort((a, b) => order * (rateOf(a) - rateOf(b)))) {
    if (left <= 0) break
    kept.push({ winner: part.winner, minutes: Math.min(part.minutes, left) })
    left -= part.minutes
  }
  return kept
}

/** The minutes of one day a premium is paid on, and why somebody should look at the day, if so. */
function priceDay(
  day: WorkedDayShift,
  priced: readonly PricedRule[],
): { parts: PricedMinutes[]; check: PremiumDayCheck['reason'] | null } {
  // Hours come in hundredths, so the minutes keep their decimals: 7.36 h is 441.6, not 442.
  const worked = roundOre(Number(day.hours) * 60)
  const shifts = shiftsOfDay(day)
  const price = (spans: readonly ShiftSpan[]) => priceShifts(spansByDate(day.work_date, spans), priced)

  if (shifts.length === 0) {
    const [wholeDay, officeDay] = [price([WHOLE_DAY]), price([ASSUMED_SHIFT])]
    if (wholeDay.every((part) => roundOre(rateOf(part)) === roundOre(rateOf(wholeDay[0])))) {
      // Two rules may share the date at one price: the one in force during the office day is named first.
      return { parts: keepMinutes([...officeDay, ...wholeDay], worked, 'best'), check: null }
    }
    const assumed = keepMinutes(officeDay, worked, 'best')
    return { parts: assumed, check: worthOf(assumed) > 0 ? 'no_times' : null }
  }

  const spans = shiftSpans(shifts)
  const parts = price(spans)
  const paid = keepMinutes(parts, worked, 'best')
  const longer = roundOre((minutesOf(parts) - worked) / 60)
  if (longer >= SHORTEST_TO_NAME && worthMore(paid, keepMinutes(parts, worked, 'worst'))) {
    return { parts: paid, check: 'break_not_placed' }
  }
  if (longer <= -SHORTEST_TO_NAME) {
    // The rest was worked at some other time of the same dates.
    const dates = { start: 0, end: Math.ceil(spans[spans.length - 1].end / MINUTES_PER_DAY) * MINUTES_PER_DAY }
    if (worthMore(price([dates]), parts)) return { parts: paid, check: 'hours_without_times' }
  }
  return { parts: paid, check: null }
}

// ============================================================
// Public API
// ============================================================

export interface ComputePremiumLinesArgs {
  employeeId: string
  /** The percent_of_hourly base (PremiumPayBasis.hourlyRate). */
  baseHourlyRate: number
  /**
   * Monthly-paid employees: the full-time and actual månadslön
   * (PremiumPayBasis.monthlySalary). Omitted for hourly-paid employees.
   */
  monthlySalary?: { fullTime: number; actual: number } | null
  workedDays: WorkedDayShift[]
  rules: readonly PremiumRule[]
}

/**
 * A day whose premium rests on a guess, for a person to look at:
 *   - break_not_placed: the shifts are longer than the hours, and the premium
 *     depends on when the break was;
 *   - hours_without_times: the shifts are shorter than the hours, and the rest
 *     may have been worked when there is a premium;
 *   - no_times: the day has no times and got a premium as if worked
 *     08:00-17:00.
 */
export interface PremiumDayCheck {
  workDate: string
  reason: 'break_not_placed' | 'hours_without_times' | 'no_times'
}

export interface ComputedPremiums {
  lines: ShiftPremiumLineItem[]
  daysToCheck: PremiumDayCheck[]
}

const DEFAULT_DESCRIPTIONS: Record<ShiftPremiumItemType, string> = {
  overtime_50: 'Övertid 50 %',
  overtime_100: 'Övertid 100 %',
  ob_weekday_evening: 'OB vardag kväll',
  ob_weekend: 'OB helg',
  ob_night: 'OB natt',
  ob_holiday: 'OB helgdag',
}

/** The premium lines of computePremiums alone, for a caller with no person to ask about a day. */
export function computePremiumLines(args: ComputePremiumLinesArgs): ShiftPremiumLineItem[] {
  return computePremiums(args).lines
}

/**
 * Compute premium line items for a single employee over a set of worked days.
 *
 * Algorithm:
 *   1. Price every applicable rule once for this employee.
 *   2. Resolve each day's shifts into per-date segments, split at midnight.
 *   3. For each segment, gather every rule-segment whose weekday matches and
 *      whose rule is valid (and, for ob_holiday, a holiday) on that date.
 *   4. Split the segment at every rule boundary, then award each sub-interval
 *      to the single winning rule that fully covers it.
 *   5. Keep at most the day's hours, the best paid minutes first.
 *   6. Aggregate (work_date × rule_id) → minutes; convert to hours + amount.
 */
export function computePremiums(args: ComputePremiumLinesArgs): ComputedPremiums {
  const { employeeId, workedDays, rules } = args
  if (workedDays.length === 0 || rules.length === 0) {
    return { lines: [], daysToCheck: [] }
  }
  const pay: PremiumPayBasis = {
    hourlyRate: args.baseHourlyRate,
    ...(args.monthlySalary ? { monthlySalary: args.monthlySalary } : {}),
  }

  const priced: PricedRule[] = []
  for (const rule of rules) {
    if (!rule.is_active || !ruleAppliesToEmployee(rule, employeeId)) continue
    const price = priceRule(rule, pay)
    if (!price) continue
    priced.push({ rule, price, segments: resolveRuleSegments(rule) })
  }
  if (priced.length === 0) return { lines: [], daysToCheck: [] }

  // Aggregate (workDate × ruleId) → minutes.
  const aggregates = new Map<string, { candidate: PricedRule; workDate: string; minutes: number }>()

  const daysToCheck: PremiumDayCheck[] = []

  for (const day of workedDays) {
    if (!(Number(day.hours) > 0)) continue
    const { parts, check } = priceDay(day, priced)
    if (check) daysToCheck.push({ workDate: day.work_date, reason: check })
    for (const { winner, minutes } of parts) {
      if (!winner) continue
      const key = `${day.work_date}::${winner.rule.id}`
      const existing = aggregates.get(key)
      if (existing) {
        existing.minutes += minutes
      } else {
        aggregates.set(key, { candidate: winner, workDate: day.work_date, minutes })
      }
    }
  }

  const lineItems: ShiftPremiumLineItem[] = []
  for (const agg of aggregates.values()) {
    const hours = roundOre(agg.minutes / 60)
    if (hours <= 0) continue
    const { rule, price } = agg.candidate
    const amount = price.amountFor(hours)
    if (amount <= 0) continue
    const fallback = DEFAULT_DESCRIPTIONS[rule.item_type]
    const desc = rule.name
      ? `${rule.name} (${agg.workDate}, ${hours} h)`
      : `${fallback} (${agg.workDate}, ${hours} h)`
    lineItems.push({
      itemType: rule.item_type,
      description: desc,
      workDate: agg.workDate,
      hours,
      amount,
      sourceRuleId: rule.id,
      basis: {
        v: 1,
        rule_id: rule.id,
        rule_name: rule.name,
        item_type: rule.item_type,
        amount_form: rule.amount_form ?? 'percent_of_hourly',
        premium_percent: rule.premium_percent == null ? null : Number(rule.premium_percent),
        monthly_divisor: rule.monthly_divisor == null ? null : Number(rule.monthly_divisor),
        sek_per_hour: rule.sek_per_hour == null ? null : Number(rule.sek_per_hour),
        hourly_divisor: rule.hourly_divisor == null ? null : Number(rule.hourly_divisor),
        valid_from: rule.valid_from ?? null,
        valid_to: rule.valid_to ?? null,
        priority: rule.priority,
        base: price.base,
        rate_per_hour: roundOre(price.ratePerHour),
        work_date: agg.workDate,
        hours,
      },
    })
  }

  lineItems.sort((a, b) => {
    if (a.workDate !== b.workDate) return a.workDate < b.workDate ? -1 : 1
    if (a.itemType !== b.itemType) return a.itemType < b.itemType ? -1 : 1
    return a.sourceRuleId < b.sourceRuleId ? -1 : a.sourceRuleId > b.sourceRuleId ? 1 : 0
  })

  return { lines: lineItems, daysToCheck }
}
