import { sruPeriodSuffix } from '@/lib/reports/sru/envelope'
import type { Ink2FieldValues } from './inputs'

/**
 * Skattereduktion för gåva for a juridisk person (IL 67 kap., SFS 2025:1361),
 * for gifts from 2026. Skatteverket, Skattereduktion för juridisk person som
 * ger gåvor: the underlag is the gifts paid in a calendar year, also with a
 * brutet räkenskapsår, and it is claimed in the return that "senast ska lämnas
 * in efter utgången av det kalenderår som gåvan skänktes". The reduction
 * itself is ./corporate-tax's (bolagsskattAfterGift).
 */

/** The first calendar year whose gifts give a skattereduktion. */
const FIRST_GIFT_YEAR = 2026

/**
 * The calendar year whose gifts the räkenskapsår ending `periodEnd` claims,
 * or null before the rules apply. A räkenskapsår ending in January to April is
 * declared in the same calendar year, so it claims the year before's gifts
 * (one ending 30 April 2027 claims 2026's); one ending in May to December is
 * declared after the year end and claims that year's own.
 */
export function giftYearOf(periodEnd: string): number | null {
  const year = Number(periodEnd.slice(0, 4))
  const giftYear = sruPeriodSuffix(periodEnd) === 'P1' ? year - 1 : year
  return giftYear >= FIRST_GIFT_YEAR ? giftYear : null
}

/**
 * The underlag the company has entered for the räkenskapsår (1.16, field code
 * 1581), whole kronor; 0 when none is entered or the year claims no gifts. A
 * räkenskapsår ending in May to August 2026 keeps it under the same code
 * although its return has no ruta for it (gavaOvrigUpplysningWarning).
 */
export function giftUnderlagOf(fieldValues: Ink2FieldValues, periodEnd: string): number {
  const value = fieldValues['1581']
  return typeof value === 'number' && value > 0 && giftYearOf(periodEnd) !== null ? value : 0
}
