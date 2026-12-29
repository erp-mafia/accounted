/**
 * What a preview says of the registered days it writes over, by who asks.
 *
 * The person who approves has to know that something registered goes, and a
 * caller that may read the payroll calendar is told what: the hours, the
 * times and the note. A key can be made with payroll:write alone (the API and
 * the consent page grant what is ticked), and a note can say why somebody was
 * away. That key is told which dates it writes over, and nothing they hold.
 */
import { scopeSatisfied } from '@/lib/auth/scope-catalog'

/**
 * May the caller of a preview read the payroll calendar? A key needs
 * payroll:read. The in-app chat brings no key: it runs as the signed-in
 * member. A tool that asks has to be handed the key's scopes
 * (KEY_SCOPE_TOOLS in the MCP server), or a key is taken for the chat.
 */
export const readsPayrollCalendar = (keyScopes: readonly string[] | undefined): boolean =>
  !keyScopes || scopeSatisfied(keyScopes, 'payroll:read')

/** The dates alone. No field when nothing is written over. */
export const overwrittenDates = (dates: string[]): { overwritten_dates?: string[] } =>
  dates.length > 0 ? { overwritten_dates: dates } : {}

/** The absence that is written over (overwrittenAbsence), as the caller may read it. */
export function overwrittenAbsenceFor<Day extends { absence_date: string }>(
  keyScopes: readonly string[] | undefined,
  days: Day[],
): { overwritten_days?: Day[]; overwritten_dates?: string[] } {
  if (!readsPayrollCalendar(keyScopes)) return overwrittenDates(days.map((day) => day.absence_date))
  return days.length > 0 ? { overwritten_days: days } : {}
}
