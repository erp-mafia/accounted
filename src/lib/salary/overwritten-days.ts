/**
 * What a proposal says of the registered days it writes over, by who asks.
 *
 * The person who approves has to know that something registered goes, and a
 * caller that may read the payroll calendar is told what: the hours, the
 * times and the note. A key can be made with payroll:write alone (the API and
 * the consent page grant what is ticked), and a note can say why somebody was
 * away. That key is told which of its dates are registered already, and not
 * their hours, times or notes. A key that lists proposals and may not read
 * payroll gets a stored one without them too (storedPreviewFor).
 */
import { scopeSatisfied } from '@/lib/auth/scope-catalog'
import type { AbsenceDayRow } from './absence'
import { sameHours } from './work-schedule'

/**
 * May the caller of a preview read the payroll calendar? A key needs
 * payroll:read. The in-app chat brings no key: it runs as the signed-in
 * member. A tool that asks has to be handed the key's scopes
 * (KEY_SCOPE_TOOLS in the MCP server), or a key is taken for the chat.
 */
export const readsPayrollCalendar = (keyScopes: readonly string[] | undefined): boolean =>
  !keyScopes || scopeSatisfied(keyScopes, 'payroll:read')

/**
 * The dates alone, for a caller that may not read what they hold. No field
 * when there is none. A dry run names every registered day that is written,
 * also one that stays the same: to name only those that change would tell the
 * hours, since such a key could try until a date was no longer named. A
 * proposal stored by a caller who may read names those that change: its hours
 * were not that key's to choose.
 */
export const overwrittenDates = (dates: string[]): { overwritten_dates?: string[] } =>
  dates.length > 0 ? { overwritten_dates: dates } : {}

interface WrittenAbsence {
  dates: readonly string[]
  hours: number
  notes?: string | null
}

/**
 * The registered days that an upsert of absence writes over: those of its
 * type that hold other hours, or a note it does not keep. The person who
 * approves it sees each as it is registered.
 */
export function overwrittenAbsence(
  registered: readonly AbsenceDayRow[],
  written: WrittenAbsence,
): Array<{ absence_date: string; hours: number; notes: string | null }> {
  return registered
    .filter((row) => written.dates.includes(row.absence_date))
    .filter((row) => !sameHours(Number(row.hours), written.hours) || (row.notes && row.notes !== written.notes))
    .map((row) => ({ absence_date: row.absence_date, hours: Number(row.hours), notes: row.notes }))
}

/** The same, as the caller may read it. */
export function overwrittenAbsenceFor(
  keyScopes: readonly string[] | undefined,
  registered: readonly AbsenceDayRow[],
  written: WrittenAbsence,
): { overwritten_days?: ReturnType<typeof overwrittenAbsence>; overwritten_dates?: string[] } {
  if (!readsPayrollCalendar(keyScopes)) {
    return overwrittenDates(registered.map((row) => row.absence_date).filter((date) => written.dates.includes(date)))
  }
  const days = overwrittenAbsence(registered, written)
  return days.length > 0 ? { overwritten_days: days } : {}
}

/** The proposals that write over registered days (their pending types). */
const CALENDAR_PROPOSALS: ReadonlySet<string> = new Set([
  'set_worked_days',
  'register_absence',
  'decide_absence_request',
  'decide_worked_hours_report',
])

/**
 * What goes with an employee's message: the times and the later run of a
 * reported day can be the registered ones, which an approval keeps when the
 * report has none.
 */
const REPORT_FIELDS = ['employee_note', 'start_time', 'end_time', 'shifts', 'carried_to_run_id']

const without = (value: object, fields: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([field]) => !fields.includes(field)))

interface StoredDays {
  overwritten_days?: Array<{ absence_date: string }>
  days?: Array<{ work_date: string; replaces?: unknown }>
  replaces?: unknown
  work_date?: string
}

/**
 * The preview of a stored proposal as the caller may read it. One staged in
 * the app, or by a key with payroll:read, holds all that its approver has to
 * see; a key that lists proposals and may not read payroll gets the
 * registered days that change as dates alone, and neither the employee's
 * message nor the note of an absence. The hours and notes that set_worked_days
 * itself writes stay in its days. Every door that answers a stored preview to
 * a key goes through this: the MCP list and the v1 view
 * (lib/pending-operations/view.ts).
 */
export function storedPreviewFor(
  keyScopes: readonly string[] | undefined,
  operationType: string,
  preview: Record<string, unknown>,
): Record<string, unknown> {
  if (readsPayrollCalendar(keyScopes) || !CALENDAR_PROPOSALS.has(operationType)) return preview
  const { overwritten_days, days, replaces, work_date } = preview as StoredDays
  const absence = Array.isArray(overwritten_days) ? overwritten_days : []
  const worked = Array.isArray(days) ? days : []
  const dates = [
    ...absence.map((day) => day.absence_date),
    ...worked.filter((day) => day.replaces).map((day) => day.work_date),
    ...(replaces && work_date ? [work_date] : []),
  ]
  // A preview without employee_note was made for such a key: the times in it are the report's own.
  const held = ['overwritten_days', 'replaces', 'notes', ...('employee_note' in preview ? REPORT_FIELDS : [])]
  return {
    ...without(preview, held),
    ...(worked.length > 0 ? { days: worked.map((day) => without(day, ['replaces'])) } : {}),
    ...overwrittenDates(dates),
  }
}
