/**
 * What a calculated run tells the person running payroll about vacation it
 * counted from the payroll calendar (register-vacation-days.ts): the cases
 * the calendar cannot settle by itself, each with the employee's name, the
 * days and the way to put it right. None of them stops the calculation.
 */

import { roundOre } from '@/lib/money'
import type { BilingualWarning } from './entered-hours-warnings'
import { describeLateDates } from './late-days'
import type { CountedVacationDays } from './register-vacation-days'
import { openBalanceDays, type OpenBalanceDays } from './vacation-balance'
import { dayCount } from './vacation-days-pay'
import type { OpenVacationLedgerRow } from './vacation-ledger'
import { paidDaysAsDaysOff, roundPaidDays } from './vacation-net-days'

export interface CalendarVacationNotes {
  /** Days in the calendar next to a vacation line entered by hand. */
  countedTwice: string[]
  /** More days than the paid days left before this run, in days off. */
  overdrawn: Array<{ employeeName: string; taken: string; left: string }>
  /** Days on a part of a week, for staff who work fewer than five days a week. */
  partWeeks: string[]
  /** Late absence on a day an earlier run counted as vacation. */
  lateOverVacation: string[]
  /** Days before the first or after the last day of employment. */
  outsideEmployment: string[]
  /** Saturdays and Sundays. */
  weekend: string[]
  /** A run whose pay lines come from another system, sent no vacation line. */
  unsent: string[]
}

export function emptyCalendarVacationNotes(): CalendarVacationNotes {
  return { countedTwice: [], overdrawn: [], partWeeks: [], lateOverVacation: [], outsideEmployment: [], weekend: [], unsent: [] }
}

/** Notes one employee's counted days (registerVacationDays). */
export function noteCountedVacation(notes: CalendarVacationNotes, employeeName: string, counted: CountedVacationDays): void {
  const note = (list: string[], dates: readonly string[]) => {
    if (dates.length > 0) list.push(`${employeeName} (${describeLateDates(dates)})`)
  }
  note(notes.partWeeks, counted.partWeekDates)
  note(notes.lateOverVacation, counted.lateOverVacation)
  note(notes.outsideEmployment, counted.outsideEmployment)
  if (counted.weekendDates.length > 0) notes.weekend.push(`${employeeName} (${counted.weekendDates.join(', ')})`)
}

/**
 * The paid days the employee has left before this run, from the open ledger
 * row of the vacation year the leave falls in, or null when there is none.
 */
export function paidDaysLeftBefore(
  rows: readonly OpenVacationLedgerRow[],
  employee: { id: string; vacation_days_per_year: number; workdays_per_week?: number | null },
  leaveYearStart: string,
): OpenBalanceDays | null {
  const row = rows.find((r) => r.employee_id === employee.id && r.vacation_year_start === leaveYearStart)
  return row ? openBalanceDays(row, employee) : null
}

/**
 * The days off a payslip takes from the paid pool: the calendar's and those on
 * the vacation lines entered by hand, with or without an amount. It is what
 * the vacation ledger counts (splitVacationTaken): every day but the ones on
 * a saved, unpaid or advance line.
 */
export function paidPoolDaysOff(
  calendarDaysOff: number,
  enteredLines: ReadonlyArray<Record<string, unknown>>,
): number {
  return roundPaidDays(
    enteredLines
      .filter((line) => !['saved', 'unpaid', 'advance'].includes(String(line.vacation_category ?? '')))
      .reduce((sum, line) => sum + (Number(line.quantity) || 0), calendarDaysOff),
  )
}

/**
 * Notes a payslip that takes more paid days than are left. The days are paid
 * as paid days all the same: the balance is only as complete as the opening
 * balance and the booked runs, so the calculation says it and the person
 * running payroll decides (Semesterlagen 4 and 7 §§: semesterlön for the days
 * earned, the rest of the leave without pay).
 */
export function noteOverdrawn(
  notes: CalendarVacationNotes,
  employeeName: string,
  args: { paidDaysOff: number; paidDaysPerDayOff: number; left: OpenBalanceDays | null },
): void {
  if (!args.left) return
  const taken = roundOre(args.paidDaysOff * args.paidDaysPerDayOff)
  if (taken <= args.left.remaining_days) return
  const left = paidDaysAsDaysOff(Math.max(0, args.left.remaining_days), args.paidDaysPerDayOff)
  notes.overdrawn.push({ employeeName, taken: dayCount(args.paidDaysOff), left: dayCount(left) })
}

export function calendarVacationWarnings(notes: CalendarVacationNotes): BilingualWarning[] {
  const warnings: BilingualWarning[] = []
  const add = (employees: readonly string[], text: (names: string) => BilingualWarning) => {
    if (employees.length === 0) return
    const names = employees.join(', ')
    const { sv } = text(names)
    const { en } = text(names.replaceAll(' till ', ' to '))
    warnings.push({ sv, en })
  }
  add(notes.countedTwice, (names) => ({
    sv:
      `Semester finns både i lönekalendern och på en inlagd semesterrad: ${names}. ` +
      'Gäller raden samma dagar, ta bort den och beräkna om, annars räknas och betalas dagarna två gånger.',
    en:
      `Vacation is both in the payroll calendar and on a vacation line entered by hand: ${names}. ` +
      'If the line is for the same days, remove it and calculate again, or the days are counted and paid twice.',
  }))
  if (notes.overdrawn.length > 0) {
    const names = (text: (n: { taken: string; left: string }) => string) =>
      notes.overdrawn.map((n) => `${n.employeeName} (${text(n)})`).join(', ')
    warnings.push({
      sv:
        `Semestern är fler dagar än de betalda semesterdagar som finns kvar enligt de bokförda lönekörningarna: ${names((n) => `${n.taken} uttagna, ${n.left} kvar`)}. ` +
        'Alla dagarna har räknats som betalda. Semesterlön betalas för intjänade dagar (Semesterlagen 4 och 7 §§): stämmer saldot, ta bort de ' +
        'överskjutande dagarna i lönekalendern, lägg in dem på en semesterrad som obetalda dagar, förskottsdagar eller sparade dagar, och beräkna om.',
      en:
        `The vacation is more days than the paid vacation days left according to the booked salary runs: ${names((n) => `${n.taken} taken, ${n.left} left`)}. ` +
        'All the days were counted as paid. Vacation pay is for days earned (Semesterlagen 4 and 7 §§): if the balance is right, remove the ' +
        'days over from the payroll calendar, enter them on a vacation line as unpaid, advance or saved days, and calculate again.',
    })
  }
  add(notes.partWeeks, (names) => ({
    sv:
      `Anställda som arbetar färre än fem dagar i veckan har semester en del av en vecka: ${names}. ` +
      'Dagarna räknas som registrerade, högst så många i veckan som den anställde arbetar. Kontrollera att det är dagar de skulle ha arbetat, ta annars bort dem i lönekalendern och beräkna om.',
    en:
      `Employees who work fewer than five days a week have vacation for part of a week: ${names}. ` +
      'The days count as registered, at most as many in the week as the employee works. Check that they are days they would have worked, otherwise remove them from the payroll calendar and calculate again.',
  }))
  add(notes.lateOverVacation, (names) => ({
    sv:
      `Frånvaro från en tidigare period ligger på dagar som en tidigare lönekörning räknade som semester: ${names}. Nu räknas dagen både som semester och som frånvaro. ` +
      'En dag med sjukdom, eller med VAB eller föräldraledighet som är semesterlönegrundande, är ingen semesterdag när den anställde har begärt det utan dröjsmål ' +
      '(Semesterlagen 15 §): ta då bort semesterdagen i en rättelse av den tidigare lönekörningen, när den är bokförd. Är dagen fortfarande semester, ta bort frånvaron i lönekalendern och beräkna om.',
    en:
      `Absence from an earlier period is on days an earlier salary run counted as vacation: ${names}. The day now counts both as vacation and as absence. ` +
      'A day of sickness, or of leave for a sick child or parental leave that earns vacation pay, is no vacation day when the employee asked for that without delay ' +
      '(Semesterlagen 15 §): then remove the vacation day in a correction of the earlier run, once it is booked. If the day is still vacation, remove the absence from the payroll calendar and calculate again.',
  }))
  add(notes.outsideEmployment, (names) => ({
    sv: `Semester i lönekalendern före anställningens första dag eller efter den sista räknas inte: ${names}.`,
    en: `Vacation in the payroll calendar before the first or after the last day of employment is not counted: ${names}.`,
  }))
  add(notes.weekend, (names) => ({
    sv:
      `Semester på lördagar och söndagar i lönekalendern räknas inte som semesterdagar (Semesterlagen 3 a §): ${names}. ` +
      'Arbetar den anställde regelbundet helger och ska dagen räknas (9 §), lägg in den som en egen semesterrad på lönebeskedet.',
    en:
      `Vacation on Saturdays and Sundays in the payroll calendar does not count as vacation days (Semesterlagen 3 a §): ${names}. ` +
      'If the employee regularly works weekends and the day is to count (9 §), enter it on a vacation line of its own on the payslip.',
  }))
  add(notes.unsent, (names) => ({
    sv:
      `Semester i lönekalendern räknas inte på en lönekörning vars lönerader kommer från ett annat system, och ingen semesterrad har skickats: ${names}. ` +
      'Skicka dagarna som en semesterrad, annars minskar inte semestersaldot.',
    en:
      `Vacation in the payroll calendar is not counted on a salary run whose pay lines come from another system, and no vacation line was sent: ${names}. ` +
      'Send the days as a vacation line, or the vacation balance does not go down.',
  }))
  return warnings
}
