/**
 * The salary run's warning about registered absence no run reads
 * (loadUnreadAbsence, derive-absence-line-items.ts), in Swedish and English.
 *
 * The calculation cannot tell a day another payroll system already deducted
 * from one nobody did, so it names the days and a person decides.
 *
 * Pure: run-calculation.ts reads the days, this says what they mean.
 */
import type { BilingualWarning } from './entered-hours-warnings'
import { describeLateDates } from './late-days'

/**
 * The warning, or null when nobody has such a day.
 * `readsPayMonth`: the run reads its own pay month, so the setting Föregående
 * månad would have a new draft read the days.
 */
export function unreadAbsenceWarning(
  entries: ReadonlyArray<{ employee: string; dates: readonly string[] }>,
  readsPayMonth: boolean,
): BilingualWarning | null {
  if (entries.length === 0) return null
  const named = (inLanguage: (dates: string) => string) =>
    entries.map(({ employee, dates }) => `${employee} (${inLanguage(describeLateDates(dates))})`).join(', ')
  return {
    sv:
      `Registrerad frånvaro före körningens avvikelseperiod räknas inte i någon lönekörning: ${named((dates) => dates)}. ` +
      'Är den redan avräknad i en tidigare lön, till exempel i ett annat löneprogram, behöver du inte göra något. ' +
      (readsPayMonth
        ? 'Annars: välj Föregående månad som Avvikelseperiod under Inställningar > Löner, ta bort utkastet och skapa körningen igen. ' +
          'Den här månadens frånvaro räknas då på nästa lön. Du kan också lägga in skillnaden som en egen rad på lönebeskedet.'
        : 'Annars: lägg in skillnaden som en egen rad på lönebeskedet.'),
    en:
      `Registered absence before the run's deviation period is not counted in any salary run: ${named((dates) => dates.replaceAll(' till ', ' to '))}. ` +
      'If an earlier salary already accounted for it, for example in another payroll program, you do not need to do anything. ' +
      (readsPayMonth
        ? 'Otherwise: choose Previous month as Deviation period under Settings > Payroll, delete the draft and create the run again. ' +
          "This month's absence is then counted on the next salary. You can also enter the difference on a line of its own on the payslip."
        : 'Otherwise: enter the difference on a line of its own on the payslip.'),
  }
}
