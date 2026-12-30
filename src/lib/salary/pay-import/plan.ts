/**
 * What a pay file becomes in the company's registers, before anything is
 * written: the plan the import dialog shows and the commit carries out.
 *
 *   - People are matched on the file's employee number (anstid) against
 *     employees.employee_number, whatever its case. Someone the file names
 *     that no employee carries needs a choice: an employee, or leave their
 *     rows out.
 *   - A standard code routes by itself (codes.ts): worked hours to the
 *     worked-days register, absence and paid vacation days to the absence
 *     register. Vacation is whole days (Semesterlagen 3 a §), so a vacation
 *     row of part of a day is left out rather than read as a day nobody
 *     took. Saved, unpaid and advance vacation, base pay and codes with no
 *     pay are read and left out, each with its reason.
 *   - Any other code is a pay code. It reaches the pay-input register through
 *     a pay type: the person's choice in the dialog, else the mapping saved
 *     for the sender, else the company pay type with the same code. A pay
 *     code none of these resolve needs a choice.
 *   - A pay code for OB or overtime is refused while the company's own OB or
 *     overtime rules are on: the rules price worked hours already, and both
 *     would be paid.
 *   - Rows of one employee, date and code are added together: one worked day
 *     per date, one pay input per pay type and price. A worked day's rows are
 *     its shifts. A shift after midnight can be that morning's or the night
 *     after's; where the file does not settle it and the company's OB or
 *     overtime rules go by it, the day is named with how it was read.
 *
 * Pure: the caller loads the company's employees, pay types, saved mappings
 * and rules (import.ts).
 */
import { addDaysIso } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { ABSENCE_RANGE_MAX_DAYS } from '../absence'
import type { AbsenceType } from '../absence-types'
import { employeeNumberKey } from '../employee-number'
import type { ApiPayInputRow, PayInputPayType } from '../pay-inputs'
import { PAY_INPUT_ITEM_TYPES } from '../pay-inputs'
import type { WorkedDayInput } from '../worked-days'
import {
  clockMinutes,
  MINUTES_PER_DAY,
  shiftColumns,
  shiftListProblem,
  shiftsOfDay,
  shiftSpans,
  type DayTimes,
  type WorkedShift,
} from '../worked-shifts'
import { defaultDayHours } from '../work-schedule'
import { codeKey, premiumCodeKind, standardCodeRoute, type PremiumCodeKind } from './codes'
import { rangeDays } from './range-days'
import type { ParsedPayFile, PayFileProblem } from './types'

export interface PlanEmployee {
  id: string
  name: string
  employee_number: string | null
  salary_type: string
  hours_per_week: number | null
  workdays_per_week: number | null
}

/** A pay code's resolution, as the person chose it in the dialog. */
export type CodeDecision =
  | { pay_type_id: string }
  /** A new pay type made from the code: its own code (a-z, digits), name and line type. */
  | { create: { code: string; name: string; item_type: string; default_unit_price?: number | null } }
  | { skip: true }

/** Someone the file names that no employee carries the number of. */
export type EmployeeDecision = { employee_id: string; save_number: boolean } | { skip: true }

export interface PlanInput {
  file: ParsedPayFile
  /** The pay-input source the rows are stored under, and the mappings are saved for (sender.ts). */
  source: string
  employees: readonly PlanEmployee[]
  payTypes: readonly PayInputPayType[]
  /** The mappings saved for this source: code key -> pay type, or null for "leave out". */
  savedMappings: ReadonlyMap<string, string | null>
  /** Whether the company's own premium rules price OB and overtime from worked hours. */
  premiumRules: { ob: boolean; overtime: boolean }
  decisions?: {
    codes?: Record<string, CodeDecision>
    employees?: Record<string, EmployeeDecision>
  }
}

export type CodeRoute = 'worked' | 'absence' | 'vacation' | 'base_pay' | 'ignored' | 'pay'

export type CodeResolution =
  | { kind: 'decided'; pay_type_id: string }
  | { kind: 'create'; code: string; name: string; item_type: string; default_unit_price?: number | null }
  | { kind: 'saved'; pay_type_id: string }
  | { kind: 'same_code'; pay_type_id: string }
  | { kind: 'skip'; by: 'decision' | 'saved' }
  | { kind: 'unresolved' }

export interface PlanCode {
  /** The code as the file writes it. */
  code: string
  key: string
  /** The sender's name for it (benamning), if any row gave one. */
  name: string | null
  route: CodeRoute
  absence_type: AbsenceType | null
  rows: number
  /** Pay codes only. */
  resolution: CodeResolution | null
  premium: PremiumCodeKind | null
}

export interface PlanPerson {
  /** The file's employee number. */
  number: string
  /** The name the file gives, if it lists people. */
  file_name: string | null
  rows: number
  employee_id: string | null
  /** How the person was found: the number, or the dialog's choice. */
  matched_by: 'number' | 'decision' | null
  skipped: boolean
  save_number: boolean
  /** An employee with the file's name and no employee number: a suggestion for the dialog, never applied by itself. */
  suggestion: string | null
}

export type LeftOutReason =
  | 'vacation'
  | 'base_pay'
  | 'ignored'
  | 'monthly_hours'
  | 'code_skipped'
  | 'employee_skipped'
  | 'no_employee_number'
  | 'range_not_absence'
  | 'range_too_long'
  /** Vacation of part of a day: the calendar takes whole days (absence.ts). */
  | 'vacation_part_day'

export interface LeftOut {
  reason: LeftOutReason
  code: string | null
  employee_number: string | null
  rows: number
}

export type Blocking =
  | { reason: 'code_unresolved'; code: string }
  | { reason: 'employee_unresolved'; number: string }
  | { reason: 'premium_twice'; kind: PremiumCodeKind; code: string }
  | { reason: 'pay_type_unusable'; code: string; pay_type_id: string; why: 'inactive' | 'not_allowed' | 'unknown' }
  /** A new pay type with no default price for rows that give hours but no price. */
  | { reason: 'price_missing'; code: string }

export interface AbsenceGroup {
  employee_id: string
  absence_type: AbsenceType
  from: string
  to: string
  /** null: one scheduled day of the employee. */
  hours_per_day: number | null
  /** A range the file gave as one row skips weekends; days the file lists one by one are taken as they are. */
  include_weekends: boolean
}

export interface PayImportPlan {
  source: string
  /** The first and last date the file's used rows carry. */
  window: { from: string; to: string } | null
  people: PlanPerson[]
  codes: PlanCode[]
  worked: Array<{ employee_id: string; days: WorkedDayInput[] }>
  absence: AbsenceGroup[]
  /** Rows for upsertPayInputs, by employee_id and the pay type's code. */
  pay_inputs: ApiPayInputRow[]
  left_out: LeftOut[]
  /** Worked days where the date of a shift after midnight is our reading and not the file's word, with that reading. */
  dates_to_check: Array<{ employee_id: string; work_date: string; read_as: Array<WorkedShift & { date: string }> }>
  blocking: Blocking[]
  problems: PayFileProblem[]
  totals: { worked_days: number; absence_days: number; pay_inputs: number }
}

const DAY_MS = 86_400_000
const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10)
function bump(map: Map<string, number>, key: string, by = 1) {
  map.set(key, (map.get(key) ?? 0) + by)
}

/** One employee's rows on one date, added together. */
interface ImportedDay {
  hours: number
  rows: number
  /** The earliest start and the latest end of the rows that have one. */
  start: string | null
  end: string | null
  /** The rows with both times, in the order of the file. */
  timed: Array<WorkedShift & { nextDay: boolean | null }>
}

/**
 * When an imported day was worked. Each row with times is a shift, so the time
 * between two of them gets no premium. They are taken by the file's own dates
 * where it has them, else in the order of the file (a night with a break is
 * written as it was worked), else by the clock. Rows that cannot be one day's
 * shifts, or that only partly have times, keep the earliest start and the
 * latest end.
 *
 * `datesAreRead`: a row that starts after midnight got its date from that
 * order and not from the file, or the file has another date for it.
 */
function importedTimes(day: ImportedDay): {
  times: Pick<WorkedDayInput, 'start_time' | 'end_time' | 'shifts'>
  datesAreRead: boolean
} {
  if (day.timed.length === day.rows) {
    const minute = (row: ImportedDay['timed'][number]) => clockMinutes(row.start_time) + (row.nextDay ? MINUTES_PER_DAY : 0)
    const byClock = [...day.timed].sort((a, b) => minute(a) - minute(b))
    const dated = day.timed.every((row) => row.nextDay !== null)
    for (const rows of dated ? [byClock] : [day.timed, byClock]) {
      if (shiftListProblem(rows)) continue
      const spans = shiftSpans(rows)
      const moved = rows.some((row, i) => row.nextDay !== null && row.nextDay !== spans[i].start >= MINUTES_PER_DAY)
      const fromOrder = !dated && day.timed.some((row, i) => row !== byClock[i])
      return { times: shiftColumns({ shifts: rows }), datesAreRead: moved || fromOrder }
    }
  }
  return { times: { start_time: day.start, end_time: day.end }, datesAreRead: false }
}

/** A day's shifts with the date each one started. */
function datedShifts(workDate: string, day: DayTimes): Array<WorkedShift & { date: string }> {
  const shifts = shiftsOfDay(day)
  const spans = shiftSpans(shifts)
  return shifts.map((shift, i) => ({ date: addDaysIso(workDate, Math.floor(spans[i].start / MINUTES_PER_DAY)), ...shift }))
}

export function planPayImport(input: PlanInput): PayImportPlan {
  const { file, source } = input
  const decisions = input.decisions ?? {}
  const left = new Map<string, LeftOut>()
  const leaveOut = (reason: LeftOutReason, code: string | null, employeeNumber: string | null) => {
    const key = `${reason}|${code ?? ''}|${employeeNumber ?? ''}`
    const entry = left.get(key) ?? { reason, code, employee_number: employeeNumber, rows: 0 }
    entry.rows += 1
    left.set(key, entry)
  }
  const blocking: Blocking[] = []

  // ── People ────────────────────────────────────────────────────────
  const byNumber = new Map<string, PlanEmployee>()
  for (const e of input.employees) if (e.employee_number) byNumber.set(employeeNumberKey(e.employee_number), e)
  const employeesById = new Map(input.employees.map((e) => [e.id, e]))
  const rowsByNumber = new Map<string, number>()
  for (const t of file.transactions) if (t.employeeNumber) bump(rowsByNumber, t.employeeNumber)
  const people: PlanPerson[] = []
  const personByNumber = new Map<string, PlanPerson>()
  for (const [number, rows] of rowsByNumber) {
    const fileName = file.people[number] ?? null
    const found = byNumber.get(employeeNumberKey(number))
    const decision = decisions.employees?.[number]
    const person: PlanPerson = {
      number,
      file_name: fileName,
      rows,
      employee_id: null,
      matched_by: null,
      skipped: false,
      save_number: false,
      suggestion: null,
    }
    if (found) {
      person.employee_id = found.id
      person.matched_by = 'number'
    } else if (decision && 'skip' in decision) {
      person.skipped = true
    } else if (decision && employeesById.has(decision.employee_id)) {
      person.employee_id = decision.employee_id
      person.matched_by = 'decision'
      person.save_number = decision.save_number && !employeesById.get(decision.employee_id)!.employee_number
    } else {
      const named = fileName
        ? input.employees.filter((e) => !e.employee_number && e.name.toLocaleLowerCase('sv-SE') === fileName.toLocaleLowerCase('sv-SE'))
        : []
      person.suggestion = named.length === 1 ? named[0].id : null
      blocking.push({ reason: 'employee_unresolved', number })
    }
    people.push(person)
    personByNumber.set(number, person)
  }

  // ── Codes ─────────────────────────────────────────────────────────
  const payTypesById = new Map(input.payTypes.map((p) => [p.id, p]))
  const payTypesByCode = new Map(input.payTypes.map((p) => [codeKey(p.code), p]))
  const codes = new Map<string, PlanCode>()
  for (const t of file.transactions) {
    const key = codeKey(t.code)
    const existing = codes.get(key)
    if (existing) {
      existing.rows += 1
      existing.name ??= t.name
      continue
    }
    const route = standardCodeRoute(t.code)
    const code: PlanCode = {
      code: t.code.trim(),
      key,
      name: t.name,
      route: route ? route.kind : 'pay',
      absence_type: route?.kind === 'absence' ? route.absenceType : null,
      rows: 1,
      resolution: null,
      premium: route ? null : premiumCodeKind(t.code),
    }
    if (!route) code.resolution = resolve(key)
    codes.set(key, code)
  }

  function resolve(key: string): CodeResolution {
    const decision = decisions.codes?.[key]
    if (decision) {
      if ('skip' in decision) return { kind: 'skip', by: 'decision' }
      if ('create' in decision) return { kind: 'create', ...decision.create }
      return { kind: 'decided', pay_type_id: decision.pay_type_id }
    }
    if (input.savedMappings.has(key)) {
      const saved = input.savedMappings.get(key)
      return saved ? { kind: 'saved', pay_type_id: saved } : { kind: 'skip', by: 'saved' }
    }
    const same = payTypesByCode.get(key)
    if (same && same.is_active) return { kind: 'same_code', pay_type_id: same.id }
    return { kind: 'unresolved' }
  }

  /** The pay type code a resolved pay code is stored under, or null when its rows are left out or cannot be. */
  const payTypeCodeOf = new Map<string, string | null>()
  for (const code of codes.values()) {
    if (code.route !== 'pay') continue
    const r = code.resolution!
    if (r.kind === 'unresolved') {
      blocking.push({ reason: 'code_unresolved', code: code.code })
      payTypeCodeOf.set(code.key, null)
      continue
    }
    if (r.kind === 'skip') {
      payTypeCodeOf.set(code.key, null)
      continue
    }
    if (code.premium && input.premiumRules[code.premium]) {
      blocking.push({ reason: 'premium_twice', kind: code.premium, code: code.code })
    }
    if (r.kind === 'create') {
      const needsPrice = file.transactions.some(
        (t) => codeKey(t.code) === code.key && t.quantity !== null && t.unitPrice === null && t.amount === null,
      )
      if (needsPrice && (r.default_unit_price ?? null) === null) blocking.push({ reason: 'price_missing', code: code.code })
      payTypeCodeOf.set(code.key, r.code)
      continue
    }
    const payType = payTypesById.get(r.pay_type_id)
    const why = !payType ? 'unknown' : !payType.is_active ? 'inactive' : !(PAY_INPUT_ITEM_TYPES as readonly string[]).includes(payType.item_type) ? 'not_allowed' : null
    if (why) {
      blocking.push({ reason: 'pay_type_unusable', code: code.code, pay_type_id: r.pay_type_id, why })
      payTypeCodeOf.set(code.key, null)
      continue
    }
    payTypeCodeOf.set(code.key, payType!.code)
  }

  // ── Rows ──────────────────────────────────────────────────────────
  const hasPremiumRules = input.premiumRules.ob || input.premiumRules.overtime
  const worked = new Map<string, Map<string, ImportedDay>>()
  const absenceDays = new Map<string, { type: AbsenceType; hours: number | null }>() // employee|date|type
  const ranges: AbsenceGroup[] = []
  const payRows = new Map<string, ApiPayInputRow & { positions: number[] }>()
  const used: string[] = []

  for (const t of file.transactions) {
    const code = codes.get(codeKey(t.code))!
    if (code.route === 'vacation' || code.route === 'base_pay' || code.route === 'ignored') {
      leaveOut(code.route, code.code, t.employeeNumber)
      continue
    }
    if (code.route === 'pay' && payTypeCodeOf.get(code.key) === null) {
      if (code.resolution?.kind === 'skip') leaveOut('code_skipped', code.code, t.employeeNumber)
      continue
    }
    if (!t.employeeNumber) {
      leaveOut('no_employee_number', code.code, null)
      continue
    }
    const person = personByNumber.get(t.employeeNumber)!
    if (person.skipped) {
      leaveOut('employee_skipped', code.code, t.employeeNumber)
      continue
    }
    if (!person.employee_id) continue
    const employee = employeesById.get(person.employee_id)!

    if (code.route === 'absence') {
      const vacation = code.absence_type === 'vacation'
      const fullDay = defaultDayHours(employee.hours_per_week, employee.workdays_per_week)
      if (t.date) {
        const hours = t.quantity !== null && t.quantity > 0 ? t.quantity : null
        // A vacation day is the whole scheduled day; within a hundredth of an
        // hour of it counts (absence.ts partialVacationRefusal), less is part
        // of a day the calendar does not take.
        if (vacation && hours !== null && fullDay - hours >= 0.015) {
          leaveOut('vacation_part_day', code.code, t.employeeNumber)
          continue
        }
        absenceDays.set(`${employee.id}|${t.date}|${code.absence_type}`, { type: code.absence_type!, hours: vacation ? null : hours })
        used.push(t.date)
      } else if (rangeDays(t.from!, t.to!, true) > ABSENCE_RANGE_MAX_DAYS) {
        // The absence register takes at most this many days in one range; a
        // longer one is left out and named, never expanded.
        leaveOut('range_too_long', code.code, t.employeeNumber)
      } else {
        const share = t.extentPercent !== null && t.extentPercent > 0 && t.extentPercent < 100 ? t.extentPercent / 100 : null
        if (vacation && share !== null) {
          leaveOut('vacation_part_day', code.code, t.employeeNumber)
          continue
        }
        ranges.push({
          employee_id: employee.id,
          absence_type: code.absence_type!,
          from: t.from!,
          to: t.to!,
          hours_per_day: share === null ? null : roundOre(fullDay * share),
          include_weekends: false,
        })
        used.push(t.from!, t.to!)
      }
      continue
    }

    if (!t.date) {
      leaveOut('range_not_absence', code.code, t.employeeNumber)
      continue
    }

    if (code.route === 'worked') {
      // Hours of a monthly-paid employee matter only to the company's own OB and overtime rules.
      if (employee.salary_type !== 'hourly' && !hasPremiumRules) {
        leaveOut('monthly_hours', code.code, t.employeeNumber)
        continue
      }
      const days = worked.get(employee.id) ?? new Map()
      const day: ImportedDay = days.get(t.date) ?? { hours: 0, rows: 0, start: null, end: null, timed: [] }
      day.hours = roundOre(day.hours + (t.quantity ?? 0))
      day.rows += 1
      if (t.startTime && (!day.start || t.startTime < day.start)) day.start = t.startTime
      if (t.endTime && (!day.end || t.endTime > day.end)) day.end = t.endTime
      if (t.startTime && t.endTime) {
        day.timed.push({ start_time: t.startTime, end_time: t.endTime, nextDay: t.startsNextDay })
      }
      days.set(t.date, day)
      worked.set(employee.id, days)
      used.push(t.date)
      continue
    }

    // A pay code: one pay input per employee, date, pay type and price.
    const payTypeCode = payTypeCodeOf.get(code.key)!
    const key = [employee.id, t.date, codeKey(payTypeCode), t.unitPrice ?? '', t.quantity === null ? 'amount' : 'quantity', JSON.stringify(t.dimensions)].join('|')
    const row = payRows.get(key)
    if (row) {
      if (row.quantity !== undefined && t.quantity !== null) row.quantity = roundOre(row.quantity + t.quantity)
      if (row.amount !== undefined && t.amount !== null) row.amount = roundOre(row.amount + t.amount)
      row.positions.push(t.position)
    } else {
      payRows.set(key, {
        employee_id: employee.id,
        pay_type_code: payTypeCode,
        date: t.date,
        ...(t.quantity !== null ? { quantity: t.quantity } : {}),
        ...(t.unitPrice !== null ? { unit_price: t.unitPrice } : {}),
        ...(t.amount !== null ? { amount: t.amount } : {}),
        ...(t.name ? { description: t.name.slice(0, 200) } : {}),
        ...(Object.keys(t.dimensions).length > 0 ? { dimensions: t.dimensions } : {}),
        positions: [t.position],
      })
    }
    used.push(t.date)
  }

  // Rows of one employee, date and pay type that differ in price or kind
  // stay apart in the register through external_ref.
  const pay_inputs: ApiPayInputRow[] = []
  const seen = new Map<string, number>()
  for (const { positions, ...row } of payRows.values()) {
    if (row.quantity === 0) delete row.quantity
    if (row.quantity === undefined && row.amount === undefined) continue
    const natural = `${row.employee_id}|${row.date}|${codeKey(row.pay_type_code)}`
    const n = seen.get(natural) ?? 0
    seen.set(natural, n + 1)
    pay_inputs.push(n === 0 ? row : { ...row, external_ref: `rad ${positions[0]}` })
  }

  const dates_to_check: PayImportPlan['dates_to_check'] = []
  const workedPlan = [...worked].map(([employee_id, days]) => ({
    employee_id,
    days: [...days]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .filter(([, d]) => d.hours > 0)
      .map(([work_date, d]) => {
        const { times, datesAreRead } = importedTimes(d)
        // The hourly pay goes by the hours alone: only the rules ask when they were.
        if (datesAreRead && hasPremiumRules) {
          dates_to_check.push({ employee_id, work_date, read_as: datedShifts(work_date, times) })
        }
        return { work_date, hours: d.hours, ...times, notes: d.rows > 1 ? `${d.rows} pass` : null }
      }),
  })).filter((e) => e.days.length > 0)

  // Days listed one by one: consecutive dates of one type and hours become one range.
  const absence: AbsenceGroup[] = [...ranges]
  const byEmployeeType = new Map<string, Array<{ date: string; hours: number | null }>>()
  for (const [key, day] of absenceDays) {
    const [employeeId, date, type] = key.split('|')
    const list = byEmployeeType.get(`${employeeId}|${type}`) ?? []
    list.push({ date, hours: day.hours })
    byEmployeeType.set(`${employeeId}|${type}`, list)
  }
  for (const [key, days] of byEmployeeType) {
    const [employeeId, type] = key.split('|')
    days.sort((a, b) => (a.date < b.date ? -1 : 1))
    let group: AbsenceGroup | null = null
    for (const d of days) {
      if (group && nextDay(group.to) === d.date && group.hours_per_day === d.hours) {
        group.to = d.date
        continue
      }
      group = { employee_id: employeeId, absence_type: type as AbsenceType, from: d.date, to: d.date, hours_per_day: d.hours, include_weekends: true }
      absence.push(group)
    }
  }

  used.sort()
  const workedDays = workedPlan.reduce((n, e) => n + e.days.length, 0)
  const absenceCount = absence.reduce((n, g) => n + rangeDays(g.from, g.to, g.include_weekends), 0)
  return {
    source,
    window: used.length > 0 ? { from: used[0], to: used[used.length - 1] } : null,
    people,
    codes: [...codes.values()],
    worked: workedPlan,
    absence,
    pay_inputs,
    left_out: [...left.values()],
    dates_to_check,
    blocking,
    problems: file.problems,
    totals: { worked_days: workedDays, absence_days: absenceCount, pay_inputs: pay_inputs.length },
  }
}
