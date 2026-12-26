/**
 * The salary run's warnings about days whose OB or overtime premium rests on a
 * guess (shift-premium-engine.ts, PremiumDayCheck), in Swedish and English.
 * The run pays them and names them, so a person can put them right before the
 * salary is paid.
 *
 * Pure: run-calculation.ts collects the days, this says what they mean.
 */
import type { BilingualWarning } from './entered-hours-warnings'
import type { PremiumDayCheck } from './shift-premium-engine'

/** One employee's days to look at. */
export interface PremiumDaysToCheck {
  employee: string
  days: readonly PremiumDayCheck[]
}

/** "Anna Andersson (2026-12-19, 2026-12-20), Omar Haddad (2026-12-21)", or null when nobody has such a day. */
function named(entries: readonly PremiumDaysToCheck[], reason: PremiumDayCheck['reason']): string | null {
  const people = entries.flatMap(({ employee, days }) => {
    const dates = days.filter((day) => day.reason === reason).map((day) => day.workDate)
    return dates.length > 0 ? [`${employee} (${dates.sort().join(', ')})`] : []
  })
  return people.length > 0 ? people.join(', ') : null
}

export function premiumDaysWarnings(entries: readonly PremiumDaysToCheck[]): BilingualWarning[] {
  const warnings: BilingualWarning[] = []
  const breaks = named(entries, 'break_not_placed')
  if (breaks) {
    warnings.push({
      sv:
        `OB och övertid kan vara räknade för högt, för det framgår inte när rasten togs: ${breaks}. ` +
        'De är räknade som om rasten togs när tillägget var lägst. Stämmer det inte, rätta dagens tider och beräkna om, eller justera skillnaden med en egen rad på lönebeskedet.',
      en:
        `OB and overtime may be too high, because nothing says when the break was taken: ${breaks}. ` +
        'They are calculated as if the break was taken when the premium was lowest. If that is not right, correct the times of the day and recalculate, or adjust the difference with a line of its own on the payslip.',
    })
  }
  const unplaced = named(entries, 'hours_without_times')
  if (unplaced) {
    warnings.push({
      sv:
        `OB och övertid kan vara räknade för lågt, för dagarna har fler timmar än vad tiderna täcker: ${unplaced}. ` +
        'Timmarna utanför tiderna har inte fått något tillägg. Rätta dagens tider eller timmar och beräkna om, eller justera skillnaden med en egen rad på lönebeskedet.',
      en:
        `OB and overtime may be too low, because the days have more hours than their times cover: ${unplaced}. ` +
        'The hours outside the times have been given no premium. Correct the times or the hours of the day and recalculate, or adjust the difference with a line of its own on the payslip.',
    })
  }
  const untimed = named(entries, 'no_times')
  if (untimed) {
    warnings.push({
      sv:
        `OB och övertid är räknade som om arbetet låg mellan 08:00 och 17:00, för dagarna saknar tider: ${untimed}. ` +
        'Stämmer det inte, ange tiderna och beräkna om, eller justera skillnaden med en egen rad på lönebeskedet.',
      en:
        `OB and overtime are calculated as if the work was done between 08:00 and 17:00, because the days have no times: ${untimed}. ` +
        'If that is not right, enter the times and recalculate, or adjust the difference with a line of its own on the payslip.',
    })
  }
  return warnings
}
