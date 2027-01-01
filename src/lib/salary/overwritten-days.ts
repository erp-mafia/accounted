/**
 * What a proposal says of the registered days it writes over, by who asks.
 *
 * The person who approves has to know that something registered goes, and a
 * caller that may read the payroll calendar is told what: the hours, the
 * times and the note. A key can be made with payroll:write alone (the API and
 * the consent page grant what is ticked), and a note can say why somebody was
 * away. That key is told which of its dates are registered already, and not
 * their hours, times or notes. What it is told of a proposal once it is
 * stored is decided in lib/pending-operations/readable-proposal.ts.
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
 * hours, since such a key could try until a date was no longer named.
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
