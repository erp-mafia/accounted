/**
 * The salary run's warning about registered absence no run reads
 * (loadUnreadAbsence, derive-absence-line-items.ts), in Swedish and English.
 *
 * The calculation cannot tell a day another payroll system already deducted
 * from one nobody did, so it names the days and a person decides.
 *
 * Pure: run-calculation.ts reads the days, this says what they mean.
 */
import type { UnreadAbsenceDay } from './derive-absence-line-items'
import type { BilingualWarning } from './entered-hours-warnings'
import { FRANVARO_ABSENCE_TYPES, describeExactDates } from './late-days'

/**
 * The warning, or null when nobody has such a day.
 * `settingReadsThem`: the run reads its own pay month and no other run reads
 * the month before, so the setting Föregående månad would have a new draft
 * read the days. That moves everything the run reads for everyone on it,
 * which the text says. A line entered by hand
 * carries no frånvarouppgift (generate-declaration.ts reads the register), so
 * with VAB or parental leave among the days the text says that too.
 */
export function unreadAbsenceWarning(
  entries: ReadonlyArray<{ employee: string; days: readonly UnreadAbsenceDay[] }>,
  settingReadsThem: boolean,
): BilingualWarning | null {
  if (entries.length === 0) return null
  const named = (inLanguage: (dates: string) => string) =>
    entries
      .map(({ employee, days }) => `${employee} (${inLanguage(describeExactDates(days.map((day) => day.date)))})`)
      .join(', ')
  const declared = entries.some(({ days }) => days.some((day) => FRANVARO_ABSENCE_TYPES.includes(day.type)))
  return {
    sv:
      `Registrerad frånvaro före körningens avvikelseperiod räknas inte i någon lönekörning: ${named((dates) => dates)}. ` +
      'Är den redan avräknad i en tidigare lön, till exempel i ett annat löneprogram, behöver du inte göra något. ' +
      (settingReadsThem
        ? 'Annars: välj Föregående månad som Avvikelseperiod under Inställningar > Löner, ta bort utkastet och skapa körningen igen. ' +
          'Då räknas föregående månads frånvaro, arbetade timmar och tillägg för alla i körningen, och den här månadens på nästa lön. ' +
          'Du kan också lägga in skillnaden som en egen rad på lönebeskedet.'
        : 'Annars: lägg in skillnaden som en egen rad på lönebeskedet.') +
      (declared ? ' Med en egen rad följer VAB och föräldraledighet inte med som frånvarouppgift i arbetsgivardeklarationen.' : ''),
    en:
      `Registered absence before the run's deviation period is not counted in any salary run: ${named((dates) => dates.replaceAll(' till ', ' to '))}. ` +
      'If an earlier salary already accounted for it, for example in another payroll program, you do not need to do anything. ' +
      (settingReadsThem
        ? 'Otherwise: choose Previous month as Deviation period under Settings > Payroll, delete the draft and create the run again. ' +
          "It then counts the previous month's absence, worked hours and supplements for everyone on the run, and this month's on the next salary. " +
          'You can also enter the difference on a line of its own on the payslip.'
        : 'Otherwise: enter the difference on a line of its own on the payslip.') +
      (declared ? ' With a line of its own, VAB and parental leave are not included as absence details in the employer declaration.' : ''),
  }
}
