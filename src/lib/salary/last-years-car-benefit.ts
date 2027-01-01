/**
 * Standing bilförmåner whose value cannot be the payment year's.
 *
 * The value of a bilförmån is worked out for one calendar year, from that
 * year's prisbasbelopp and the statslåneränta at the end of November before it
 * (IL 61 kap. 5 §). employee_benefits holds the monthly value somebody worked
 * out and typed, and a row without an end date goes on into the next year with
 * it. A row last saved on 30 November or earlier was saved before the payment
 * year's value could be known, so the run says so. Nothing is changed: the
 * value needs the car's price and fordonsskatt, which the row does not hold.
 */
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { BilingualWarning } from './entered-hours-warnings'

export interface SavedBenefit {
  benefit_type: string
  /** When the row was last saved; absent, nothing is claimed. */
  updated_at?: string | null
}

/** Whether a bilförmån was last saved before the value for the payment year could be worked out. */
export function isLastYearsCarBenefit(benefit: SavedBenefit, paymentDate: string): boolean {
  if (benefit.benefit_type !== 'car' || !benefit.updated_at) return false
  const lastNovember = `${Number(paymentDate.slice(0, 4)) - 1}-11-30`
  return todayIsoStockholm(new Date(benefit.updated_at)) <= lastNovember
}

/** The run's warning, or null without any. `benefits`: one 'Name ("description")' per row. */
export function lastYearsCarBenefitWarning(benefits: readonly string[], paymentDate: string): BilingualWarning | null {
  if (benefits.length === 0) return null
  const year = paymentDate.slice(0, 4)
  const names = benefits.join(', ')
  return {
    sv:
      `Bilförmånens värde räknas ut för ett kalenderår i taget, och värdet här sparades innan ${year} års kunde räknas ut: ${names}. ` +
      `Räkna ut värdet för ${year} hos Skatteverket, lägg till förmånen med det värdet under Förmåner på den anställda, ta bort den gamla och beräkna om.`,
    en:
      `The value of a company car benefit is worked out for one calendar year at a time, and the value here was saved before the one for ${year} could be worked out: ${names}. ` +
      `Work out the value for ${year} at Skatteverket, add the benefit with that value under Benefits on the employee, remove the old one and calculate again.`,
  }
}
