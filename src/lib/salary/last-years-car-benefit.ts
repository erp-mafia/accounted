/**
 * Standing bilförmåner whose value is taken to be an earlier year's.
 *
 * The value of a bilförmån is worked out for one calendar year, from that
 * year's prisbasbelopp and the statslåneränta at the end of November before it
 * (IL 61 kap. 5 §). employee_benefits holds the monthly value somebody worked
 * out and typed, and a row without an end date goes on into the next year with
 * it. The statslåneränta the payment year's value needs is the one November
 * ends with, so a row last saved before December is taken to hold an earlier
 * year's, and the run says so. Nothing is changed: the value needs the car's
 * price and fordonsskatt, which the row does not hold.
 *
 * The advice ends the old row rather than removing it: a correction of a
 * month it applied to reads it, and a removed one it does not.
 */
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { BilingualWarning } from './entered-hours-warnings'

/** In a car row's metadata: when its value was saved, once something else on the row has been saved since. */
export const CAR_VALUE_SAVED_AT = 'value_saved_at'

export interface SavedBenefit {
  benefit_type: string
  metadata?: Record<string, unknown> | null
  /** When the row was last saved; absent, nothing is claimed. */
  updated_at?: string | null
}

/** Whether a bilförmån was last saved before December of the year before the payment year. */
export function isLastYearsCarBenefit(benefit: SavedBenefit, paymentDate: string): boolean {
  if (benefit.benefit_type !== 'car' || !benefit.updated_at) return false
  const lastNovember = `${Number(paymentDate.slice(0, 4)) - 1}-11-30`
  // The metadata is the caller's to write too: anything but a date there says nothing.
  const valueSavedAt = Date.parse(String(benefit.metadata?.[CAR_VALUE_SAVED_AT]))
  return todayIsoStockholm(new Date(valueSavedAt || benefit.updated_at)) <= lastNovember
}

/** The run's warning, or null without any. `benefits`: one 'Name ("description")' per row. */
export function lastYearsCarBenefitWarning(benefits: readonly string[], paymentDate: string): BilingualWarning | null {
  if (benefits.length === 0) return null
  const year = Number(paymentDate.slice(0, 4))
  const names = benefits.join(', ')
  return {
    sv:
      `Bilförmånens värde räknas ut för ett kalenderår i taget, och värdet här sparades före december ${year - 1}: ${names}. ` +
      `Räkna ut värdet för ${year} hos Skatteverket och lägg till förmånen med det från 1 januari ${year}, under Förmåner på den anställda, med samma slutdatum om den har ett. ` +
      `Avsluta den gamla den 31 december ${year - 1} och beräkna om. ` +
      `Började den gälla först ${year}, behåll startdagen och ta bort den gamla i stället.`,
    en:
      `The value of a company car benefit is worked out for one calendar year at a time, and the value here was saved before December ${year - 1}: ${names}. ` +
      `Work out the value for ${year} at Skatteverket and add the benefit with it from 1 January ${year}, under Benefits on the employee, with the same end date if it has one. ` +
      `Then end the old one on 31 December ${year - 1} and calculate again. ` +
      `If it began as late as ${year}, keep its start date and remove the old one instead.`,
  }
}
